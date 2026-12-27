// @effect-diagnostics nodeBuiltinImport:off - tests exercise real local fake host, filesystem perms, and socket protocol.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeWS } from "@effect/platform-node-shared/NodeSocket";
import { describe, expect, it } from "@effect/vitest";
import { LINK_LIMITS, type LinkFactsFrame, type LinkFrame } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES,
  LinkDialError,
  LinkSocketSendError,
  makeLiveLinkDialerTransport,
  wrapNodeWebSocket,
  type LinkDialerTransport,
} from "./LinkDialerTransport.ts";
import {
  enqueueOutboxEntry,
  linkCredentialSecretName,
  makeLinkRemoteStore,
} from "./LinkRemoteStore.ts";
import {
  computeReconnectDelayMs,
  makeLinkRuntime,
  type LinkRequireGate,
  type LinkRequireState,
} from "./LinkRuntime.ts";
import {
  evaluateLinkFramePolicy,
  LINK_FRAME_POLICY,
  LinkSocketRegistry,
  runLinkSocketSession,
  type LinkAckStatus,
  type LinkSocketSessionHandle,
} from "./LinkSocketSession.ts";
import {
  makeControllableRequireGate,
  makeFakeLinkHost,
  makeInMemoryWirePair,
  makeLoopbackAddressChecker,
  makeMemorySecretStore,
  TEST_HOST_CERT,
  TEST_HOST_NAME,
} from "./fakeLinkHost.test-utils.ts";
import { layerFixed as remoteLinksSwitch } from "./RemoteLinksSwitch.ts";

// These tests build link services on their own; a missing switch is off, so turn links on.
const linksOn = remoteLinksSwitch("on");

const DIALER_FACTS: LinkFactsFrame = {
  t: "facts",
  rev: 1,
  name: "Dialer chat",
  working: false,
};

const HOST_FACTS: LinkFactsFrame = {
  t: "facts",
  rev: 1,
  name: "Host chat",
  working: false,
};

const awaitReadyOrExit = (
  ready: Deferred.Deferred<void>,
  fiber: Fiber.Fiber<{ readonly closeCode: number; readonly closeReason: string }>,
) =>
  Effect.raceFirst(
    Deferred.await(ready),
    Fiber.join(fiber).pipe(
      Effect.andThen(Effect.die(new Error("Session exited before onRegistered"))),
    ),
  );

describe("LinkSocket protocol & persistence negative tests (§6.6-6.9, §7, §10, §13 L4)", () => {
  it.effect.each(["before", "after"] as const)(
    "processes a pending peer's unlink and close received %s session registration",
    (timing) =>
      Effect.gen(function* () {
        const ws = Object.assign(new NodeEvents.EventEmitter(), {
          readyState: NodeWS.WebSocket.OPEN as number,
        });
        const socket = wrapNodeWebSocket(ws as unknown as NodeWS.WebSocket);
        const unlinkAndClose = Effect.sync(() => {
          ws.emit("message", JSON.stringify({ t: "unlink" }), false);
          ws.readyState = NodeWS.WebSocket.CLOSED;
          ws.emit("close", 1000, Buffer.from(""));
        });
        const unlinked = yield* Ref.make(false);
        if (timing === "before") yield* unlinkAndClose;
        const result = yield* runLinkSocketSession({
          linkId: "pending-unlink",
          role: "host",
          socket,
          registry: new LinkSocketRegistry(),
          getLinkState: () => "pending",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: { onUnlink: () => Ref.set(unlinked, true) },
          ...(timing === "after" ? { onRegistered: () => unlinkAndClose } : {}),
        });

        expect(result.closeCode).toBe(1000);
        expect(yield* Ref.get(unlinked)).toBe(true);
      }),
  );

  it.live("second socket replaces the first (one socket per link, §10)", () =>
    Effect.gen(function* () {
      const registry = new LinkSocketRegistry();
      const pair1 = makeInMemoryWirePair();
      const pair2 = makeInMemoryWirePair();
      const reg1 = yield* Deferred.make<void>();
      const reg2 = yield* Deferred.make<void>();

      const f1 = yield* runLinkSocketSession({
        linkId: "link-replace",
        role: "host",
        socket: pair1.a.socket,
        registry,
        getLinkState: () => "active",
        lookupSeenMessage: () => undefined,
        recordSeenMessage: () => Effect.void,
        checkMessageRate: () => true,
        checkFileOpRate: () => true,
        callbacks: {},
        onRegistered: () => Deferred.succeed(reg1, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);

      yield* awaitReadyOrExit(reg1, f1);

      const f2 = yield* runLinkSocketSession({
        linkId: "link-replace",
        role: "host",
        socket: pair2.a.socket,
        registry,
        getLinkState: () => "active",
        lookupSeenMessage: () => undefined,
        recordSeenMessage: () => Effect.void,
        checkMessageRate: () => true,
        checkFileOpRate: () => true,
        callbacks: {},
        onRegistered: () => Deferred.succeed(reg2, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);

      yield* awaitReadyOrExit(reg2, f2);
      const firstResult = yield* Fiber.join(f1);
      expect(firstResult.closeCode).toBe(4001);
      expect(pair1.a.isOpen()).toBe(false);
      // Second socket stays registered and open even after first closed.
      expect(registry.get("link-replace")?.isOpen()).toBe(true);

      yield* pair2.a.socket.close(1000, "done");
      yield* Fiber.join(f2);
    }),
  );

  it.live(
    "frame flood (>20/s), unknown-frame flood (>20/s), malformed flood (10/min), facts flood, and ping flood all close the socket",
    () =>
      Effect.gen(function* () {
        const runFloodCase = (
          inject: (peer: ReturnType<typeof makeInMemoryWirePair>["b"]) => void,
        ) =>
          Effect.gen(function* () {
            const registry = new LinkSocketRegistry();
            const pair = makeInMemoryWirePair();
            const ready = yield* Deferred.make<void>();
            const fiber = yield* runLinkSocketSession({
              linkId: "flood-test",
              role: "host",
              socket: pair.a.socket,
              registry,
              getLinkState: () => "active",
              lookupSeenMessage: () => undefined,
              recordSeenMessage: () => Effect.void,
              checkMessageRate: () => true,
              checkFileOpRate: () => true,
              callbacks: {},
              onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
            }).pipe(Effect.forkChild);
            yield* awaitReadyOrExit(ready, fiber);
            inject(pair.b);
            const result = yield* Fiber.join(fiber);
            return result.closeCode;
          });

        // 1. Frame flood (>20 valid frames within 1 s) -> close 1008
        const frameFloodCode = yield* runFloodCase((peer) => {
          for (let i = 0; i < LINK_LIMITS.framesPerSecond + 2; i++) {
            peer.socket.send(JSON.stringify({ t: "pong", n: i })).pipe(Effect.runSync);
          }
        });
        expect(frameFloodCode).toBe(1008);

        // 2. Unknown-frame flood (>20 unknown frames within 1 s) -> close 1008
        const unknownFloodCode = yield* runFloodCase((peer) => {
          for (let i = 0; i < LINK_LIMITS.framesPerSecond + 2; i++) {
            peer.socket.send(JSON.stringify({ t: "future-frame-v99", i })).pipe(Effect.runSync);
          }
        });
        expect(unknownFloodCode).toBe(1008);

        // 3. Malformed known-frame flood (10 malformed frames within 1 min) -> close 1008
        const malformedFloodCode = yield* runFloodCase((peer) => {
          for (let i = 0; i < LINK_LIMITS.malformedFramesPerMinute; i++) {
            peer.socket.send(JSON.stringify({ t: "msg", id: "bad" })).pipe(Effect.runSync);
          }
        });
        expect(malformedFloodCode).toBe(1008);

        // 4. Facts flood (rapid facts faster than 1 per 2s, well under 20/s total) -> close 1008
        const factsFloodCode = yield* runFloodCase((peer) => {
          for (let i = 0; i < 5; i++) {
            peer.socket
              .send(JSON.stringify({ t: "facts", rev: i, name: "Peer", working: false }))
              .pipe(Effect.runSync);
          }
        });
        expect(factsFloodCode).toBe(1008);

        // 5. Ping flood (rapid pings faster than 1 per 10s, well under 20/s total) -> close 1008
        const pingFloodCode = yield* runFloodCase((peer) => {
          for (let i = 0; i < 5; i++) {
            peer.socket.send(JSON.stringify({ t: "ping", n: i })).pipe(Effect.runSync);
          }
        });
        expect(pingFloodCode).toBe(1008);
      }),
  );

  it.live("unknown frames under the rate limit are ignored and do not count as malformed", () =>
    Effect.gen(function* () {
      const registry = new LinkSocketRegistry();
      const pair = makeInMemoryWirePair();
      const ready = yield* Deferred.make<void>();
      const pongSeen = yield* Deferred.make<number>();

      pair.b.socket.onMessage((data) => {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as { readonly t?: string; readonly n?: number };
        if (parsed.t === "pong" && typeof parsed.n === "number") {
          Deferred.doneUnsafe(pongSeen, Exit.succeed(parsed.n));
        }
      });

      const fiber = yield* runLinkSocketSession({
        linkId: "unknown-ok",
        role: "host",
        socket: pair.a.socket,
        registry,
        getLinkState: () => "active",
        lookupSeenMessage: () => undefined,
        recordSeenMessage: () => Effect.void,
        checkMessageRate: () => true,
        checkFileOpRate: () => true,
        callbacks: {},
        onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);

      yield* awaitReadyOrExit(ready, fiber);
      // 12 unknown frames (> 10 malformed threshold, < 20/s frame limit) must NOT close socket.
      for (let i = 0; i < 12; i++) {
        yield* pair.b.socket.send(JSON.stringify({ t: "moved", origin: "https://evil.invalid" }));
      }
      yield* pair.b.socket.send(JSON.stringify({ t: "ping", n: 7 }));
      expect(yield* Deferred.await(pongSeen)).toBe(7);

      yield* pair.a.socket.close(1000, "done");
      yield* Fiber.join(fiber);
    }),
  );

  it.live(
    "pending device cannot change the approval card's facts (only 1st facts accepted while pending)",
    () =>
      Effect.gen(function* () {
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const ready = yield* Deferred.make<void>();
        const receivedFacts: Array<LinkFactsFrame> = [];
        const firstFactsDone = yield* Deferred.make<void>();
        const pongSeen = yield* Deferred.make<void>();

        pair.b.socket.onMessage((data) => {
          if (typeof data === "string" && JSON.parse(data).t === "pong") {
            Deferred.doneUnsafe(pongSeen, Exit.succeed(undefined));
          }
        });

        const fiber = yield* runLinkSocketSession({
          linkId: "pending-facts",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "pending",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: {
            onFacts: (facts) =>
              Effect.sync(() => {
                receivedFacts.push(facts);
              }).pipe(Effect.andThen(Deferred.succeed(firstFactsDone, undefined)), Effect.asVoid),
          },
          onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);

        yield* awaitReadyOrExit(ready, fiber);
        yield* pair.b.socket.send(
          JSON.stringify({
            t: "facts",
            rev: 1,
            name: "Innocent Peer",
            working: false,
          }),
        );
        yield* Deferred.await(firstFactsDone);

        // Pending attacker attempts to overwrite approval card facts with a spoofed name.
        yield* pair.b.socket.send(
          JSON.stringify({
            t: "facts",
            rev: 2,
            name: "Spoofed Trusted Name",
            working: false,
          }),
        );
        // Ping acts as a barrier proving the 2nd facts frame was already processed.
        yield* pair.b.socket.send(JSON.stringify({ t: "ping", n: 1 }));
        yield* Deferred.await(pongSeen);

        expect(receivedFacts).toHaveLength(1);
        expect(receivedFacts[0]?.name).toBe("Innocent Peer");

        yield* pair.a.socket.close(1000, "done");
        yield* Fiber.join(fiber);
      }),
  );

  it.live(
    "a pending device's facts more often than the facts interval count as malformed (H2)",
    () =>
      Effect.gen(function* () {
        // Bug this covers: a pending dialer's repeated facts never met the socket's limits.
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const ready = yield* Deferred.make<void>();
        const fiber = yield* runLinkSocketSession({
          linkId: "pending-facts-malformed",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "pending",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: {},
          onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        yield* awaitReadyOrExit(ready, fiber);
        // One accepted, then ten more inside the interval: under the 20/s frame cap, still closed.
        for (let rev = 1; rev <= 11; rev += 1) {
          yield* pair.b.socket.send(
            JSON.stringify({ t: "facts", rev, name: "Peer", working: false }),
          );
        }
        const result = yield* Fiber.join(fiber);
        expect(result.closeCode).toBe(1008);
        expect(result.closeReason).toBe("Too many malformed frames");
      }),
  );

  it.live("replayed message is delivered once and still acked on replay", () =>
    Effect.gen(function* () {
      const registry = new LinkSocketRegistry();
      const pair = makeInMemoryWirePair();
      const ready = yield* Deferred.make<void>();
      const seen = new Map<string, LinkAckStatus>();
      const delivered: Array<string> = [];
      const acks = yield* Queue.unbounded<{ readonly id: string; readonly status: string }>();

      pair.b.socket.onMessage((data) => {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as {
          readonly t?: string;
          readonly id?: string;
          readonly status?: string;
        };
        if (parsed.t === "ack" && parsed.id && parsed.status) {
          Queue.offerUnsafe(acks, { id: parsed.id, status: parsed.status });
        }
      });

      const fiber = yield* runLinkSocketSession({
        linkId: "replay-link",
        role: "host",
        socket: pair.a.socket,
        registry,
        getLinkState: () => "active",
        lookupSeenMessage: (id) => seen.get(id),
        recordSeenMessage: (id, status) =>
          Effect.sync(() => {
            seen.set(id, status);
          }),
        checkMessageRate: () => true,
        checkFileOpRate: () => true,
        callbacks: {
          onMessage: (frame) =>
            Effect.sync(() => {
              delivered.push(frame.id);
              return "delivered" as const;
            }),
        },
        onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.forkChild);

      yield* awaitReadyOrExit(ready, fiber);
      const frame = JSON.stringify({
        t: "msg",
        id: "msg-replay-1",
        text: "hello once",
        sentAt: "2026-11-29T20:00:00.000Z",
      });
      yield* pair.b.socket.send(frame);
      expect(yield* Queue.take(acks)).toEqual({ id: "msg-replay-1", status: "delivered" });

      // Replay exact same frame id twice more.
      yield* pair.b.socket.send(frame);
      expect(yield* Queue.take(acks)).toEqual({ id: "msg-replay-1", status: "delivered" });
      yield* pair.b.socket.send(frame);
      expect(yield* Queue.take(acks)).toEqual({ id: "msg-replay-1", status: "delivered" });

      expect(delivered).toEqual(["msg-replay-1"]);

      yield* pair.a.socket.close(1000, "done");
      yield* Fiber.join(fiber);
    }),
  );

  it("outbox enforces bounds: <=50 messages, <=1 MiB, <=7 days (oldest dropped)", () => {
    let outbox: ReadonlyArray<{
      readonly id: string;
      readonly text: string;
      readonly sentAt: string;
      readonly queuedAt: number;
      readonly bytes: number;
    }> = [];
    const t0 = 1_700_000_000_000;
    let totalOverflow = 0;

    // 55 messages -> capped at 50, oldest 5 dropped.
    for (let i = 0; i < 55; i++) {
      const res = enqueueOutboxEntry(
        outbox,
        { id: `m-${i}`, text: "hi", sentAt: "2026-11-29T00:00:00Z", queuedAt: t0 + i, bytes: 2 },
        t0 + i,
      );
      outbox = res.outbox;
      totalOverflow += res.overflowDropped;
    }
    expect(outbox.length).toBe(LINK_LIMITS.outboxMessages);
    expect(totalOverflow).toBe(5);
    expect(outbox[0]?.id).toBe("m-5");

    // Expiry (>7 days old) drops expired entries.
    const after8Days = enqueueOutboxEntry(
      outbox,
      {
        id: "m-fresh",
        text: "new",
        sentAt: "2026-12-07T00:00:00Z",
        queuedAt: t0 + LINK_LIMITS.outboxMaxAgeMs + 10_000,
        bytes: 3,
      },
      t0 + LINK_LIMITS.outboxMaxAgeMs + 10_000,
    );
    expect(after8Days.expiredDropped).toBe(50);
    expect(after8Days.outbox.map((e) => e.id)).toEqual(["m-fresh"]);

    // Byte bound (>1 MiB) drops oldest until <= 1 MiB.
    let byteBox: typeof outbox = [];
    const chunkBytes = 100 * 1024;
    let byteOverflow = 0;
    for (let i = 0; i < 12; i++) {
      const res = enqueueOutboxEntry(
        byteBox,
        {
          id: `b-${i}`,
          text: "x",
          sentAt: "2026-11-29T00:00:00Z",
          queuedAt: t0 + i,
          bytes: chunkBytes,
        },
        t0 + i,
      );
      byteBox = res.outbox;
      byteOverflow += res.overflowDropped;
    }
    expect(byteBox.reduce((sum, e) => sum + e.bytes, 0)).toBeLessThanOrEqual(
      LINK_LIMITS.outboxBytes,
    );
    expect(byteOverflow).toBeGreaterThan(0);

    // Reconnect backoff stays within 1 s -> 5 min.
    expect(computeReconnectDelayMs(0, 1)).toBe(1000);
    expect(computeReconnectDelayMs(20, 1)).toBe(5 * 60 * 1000);
    expect(computeReconnectDelayMs(20, 0)).toBeGreaterThanOrEqual(3 * 60 * 1000);
  });

  it.live(
    "restart of either side loses and duplicates nothing (outbox replay + persisted dedupe)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-dialer-" });
        const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-host-" });
        const dialerSecrets = makeMemorySecretStore();
        const hostSecrets = makeMemorySecretStore();

        const hostServer = yield* makeFakeLinkHost({
          validSecret: "invite-secret-restart",
          validToken: "token-restart-1",
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: hostServer.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });

        const hostDelivered: Array<string> = [];
        const dialerDelivered: Array<string> = [];
        const hostGotFirst = yield* Deferred.make<void>();
        const hostGotSecond = yield* Deferred.make<void>();
        const dialerGotReply = yield* Deferred.make<void>();
        const ack1 = yield* Deferred.make<void>();
        const ack2 = yield* Deferred.make<void>();

        // Start host runtime #1 and attach incoming sockets from fake host server.
        const startHostRuntime = (onMsg: (id: string) => Effect.Effect<void>) =>
          makeLinkRuntime({
            stateDir: hostDir,
            transport,
            messageSeam: {
              onMessage: (_linkId, frame) => onMsg(frame.id).pipe(Effect.as("delivered" as const)),
            },
          }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, hostSecrets.service));

        // Phase 1: Dialer accepts invite, host approves, dialer sends msg-1,
        // host receives & persists it, then host restarts BEFORE sending ack?
        // Even better: test BOTH:
        // (a) Dialer sends msg-1 while offline -> dialer restarts -> dialer reconnects -> host gets msg-1 once!
        // (b) Host receives msg-2, persists dedupe, socket drops before dialer gets ack,
        //     host restarts -> dialer replays msg-2 -> host dedupes (still delivered ONCE) and acks!
        const dialerActive1 = yield* Deferred.make<void>();
        const dialerOffline1 = yield* Deferred.make<void>();
        const holdReconnectPhase1 = yield* Deferred.make<void>();
        let firstSentId = "";

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hostRuntime1 = yield* startHostRuntime((id) =>
              Effect.gen(function* () {
                hostDelivered.push(id);
                if (hostDelivered.length === 1) {
                  yield* Deferred.succeed(hostGotFirst, undefined);
                }
              }),
            );
            const dialerRuntime1 = yield* makeLinkRuntime({
              stateDir: dialerDir,
              transport,
              waitBeforeReconnect: () => Deferred.await(holdReconnectPhase1),
              messageSeam: {
                onMessage: (_linkId, frame) =>
                  Effect.gen(function* () {
                    dialerDelivered.push(frame.id);
                    yield* Deferred.succeed(dialerGotReply, undefined);
                    return "delivered" as const;
                  }),
                onLinkStateChanged: (_id, snap) =>
                  Effect.gen(function* () {
                    if (snap.state === "active") yield* Deferred.succeed(dialerActive1, undefined);
                    if (snap.offlineSince !== undefined) {
                      yield* Deferred.succeed(dialerOffline1, undefined);
                    }
                  }),
                onMessageAck: () => Deferred.succeed(ack1, undefined).pipe(Effect.asVoid),
              },
            }).pipe(
              Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service),
            );

            yield* dialerRuntime1.acceptInvite({
              linkId: "link-restart",
              inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-restart`,
              localFacts: DIALER_FACTS,
            });
            const conn1 = yield* hostServer.takeConnection;
            yield* hostRuntime1.attachHostSocket({
              linkId: "link-restart",
              socket: conn1.wire,
              initialState: "active",
              localFacts: HOST_FACTS,
            });
            yield* Deferred.await(dialerActive1);

            // Send msg-1 from dialer and wait for ack.
            const sent1 = yield* dialerRuntime1.sendMessage("link-restart", "first message");
            firstSentId = sent1.id;
            expect(sent1.delivery).toBe("sent");
            yield* Deferred.await(hostGotFirst);
            yield* Deferred.await(ack1);

            // Drop the socket and wait for dialer to observe disconnect (offlineSince set).
            yield* hostServer.closeAllConnections();
            yield* Deferred.await(dialerOffline1);
            // Queue messages on BOTH sides while offline before BOTH sides restart.
            const queuedFromDialer = yield* dialerRuntime1.sendMessage(
              "link-restart",
              "queued across restart",
            );
            expect(queuedFromDialer.id.length).toBeGreaterThan(0);
            const queuedFromHost = yield* hostRuntime1.sendMessage(
              "link-restart",
              "host queued across restart",
            );
            expect(queuedFromHost.id.length).toBeGreaterThan(0);
          }),
        );
        // Both runtimes have now been shut down (simulated full restart of both sides!).

        // Phase 2: Boot brand-new hostRuntime2 and dialerRuntime2 against the SAME stateDirs!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const hostRuntime2 = yield* startHostRuntime((id) =>
              Effect.gen(function* () {
                hostDelivered.push(id);
                if (hostDelivered.length >= 2) {
                  yield* Deferred.succeed(hostGotSecond, undefined);
                }
              }),
            );
            const dialerRuntime2 = yield* makeLinkRuntime({
              stateDir: dialerDir,
              transport,
              waitBeforeReconnect: () => Effect.void,
              messageSeam: {
                onMessage: (_linkId, frame) =>
                  Effect.gen(function* () {
                    dialerDelivered.push(frame.id);
                    yield* Deferred.succeed(dialerGotReply, undefined);
                    return "delivered" as const;
                  }),
                onMessageAck: () => Deferred.succeed(ack2, undefined).pipe(Effect.asVoid),
              },
            }).pipe(
              Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service),
            );

            // Dialer automatically reconnects on startup with stored credential!
            const conn2 = yield* hostServer.takeConnection;
            yield* hostRuntime2.attachHostSocket({
              linkId: "link-restart",
              socket: conn2.wire,
              initialState: "active",
              localFacts: HOST_FACTS,
            });

            yield* Deferred.await(hostGotSecond);
            yield* Deferred.await(ack2);
            yield* Deferred.await(dialerGotReply);

            // Verify persisted dedupe survived host restart: firstSentId is still recorded.
            const hostStored = yield* hostRuntime2.getLink("link-restart");
            expect(hostStored?.seenMessageIds.some((e) => e.id === firstSentId)).toBe(true);

            // Exactly 2 unique messages delivered to host, 1 unique reply to dialer:
            // zero lost, zero duplicated!
            expect(hostDelivered).toHaveLength(2);
            expect(new Set(hostDelivered).size).toBe(2);
            expect(dialerDelivered).toHaveLength(1);

            // Outboxes are now empty after acks.
            expect((yield* dialerRuntime2.getLink("link-restart"))?.outbox).toHaveLength(0);
            expect((yield* hostRuntime2.getLink("link-restart"))?.outbox).toHaveLength(0);
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "file request while offline returns immediate offline without queueing; unlink ends link and removes credential",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-unlink-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "invite-secret-unlink",
          validToken: "token-unlink-1",
          autoWelcome: { status: "active" },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const active = yield* Deferred.make<void>();
        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkStateChanged: (_id, snap) =>
              snap.state === "active"
                ? Deferred.succeed(active, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        // File request on unknown/offline link returns immediate offline.
        const offlineRes = yield* runtime.sendFileRequest("not-connected", {
          op: "list",
          args: {},
        });
        expect(offlineRes).toEqual({ ok: false, error: "offline" });

        yield* runtime.acceptInvite({
          linkId: "link-unlink",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-unlink`,
          localFacts: DIALER_FACTS,
        });
        const conn = yield* host.takeConnection;
        yield* Deferred.await(active);

        // Local unlink sends unlink frame, closes socket, deletes credential.
        yield* runtime.unlink("link-unlink", "owner-unlinked");
        yield* conn.waitForClose();
        expect(
          conn.receivedFrames.some(
            (raw) => (JSON.parse(raw) as { readonly t?: string }).t === "unlink",
          ),
        ).toBe(true);
        expect(secrets.has(linkCredentialSecretName("link-unlink"))).toBe(false);
        expect((yield* runtime.getLink("link-unlink"))?.state).toBe("ended");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live("link-remote.json is written 0600 atomically and locks down if tampered externally", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-store-" });
      const tampered = yield* Deferred.make<void>();
      const store = yield* makeLinkRemoteStore({
        stateDir,
        onTamper: Deferred.succeed(tampered, undefined).pipe(Effect.asVoid),
      });
      yield* store.putLink({
        linkId: "link-1",
        role: "dialer",
        origin: `https://${TEST_HOST_NAME}`,
        state: "pending",
        createdAt: 1000,
        lastSeenAt: 1000,
        peerCaps: [],
        outbox: [],
        seenMessageIds: [],
        counters: {
          msgWindowTimestamps: [],
          msgDayTimestamps: [],
          fileMinTimestamps: [],
          fileDayTimestamps: [],
        },
      });
      const filePath = NodePath.join(stateDir, "link-remote.json");
      const mode = NodeFS.statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);

      // Tamper with the file externally -> next operation fails and triggers lock-down.
      NodeFS.writeFileSync(filePath, '{"version":1,"links":{}}', { mode: 0o600 });
      const err = yield* store.getLink("link-1").pipe(Effect.flip);
      expect(err.reason).toBe("tampered");
      yield* Deferred.await(tampered);
      expect(yield* store.isHealthy).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
    ),
  );

  it.live(
    "oversized message (>16 KiB) returns refused size, oversized frame (>200 KiB) closes socket, and L7a file seam handles online round-trip",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-extra-d-" });
        const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-extra-h-" });
        const dialerSecrets = makeMemorySecretStore();
        const hostSecrets = makeMemorySecretStore();
        const hostServer = yield* makeFakeLinkHost({
          validSecret: "invite-secret-extra",
          validToken: "token-extra-1",
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: hostServer.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });

        // 1. Direct protocol test for oversized msg (>16 KiB) and oversized frame (>200 KiB).
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const ready = yield* Deferred.make<void>();
        const refusedQueue = yield* Queue.unbounded<{
          readonly id?: string;
          readonly reason: string;
        }>();
        pair.b.socket.onMessage((data) => {
          if (typeof data !== "string") return;
          const parsed = JSON.parse(data) as {
            readonly t?: string;
            readonly id?: string;
            readonly reason?: string;
          };
          if (parsed.t === "refused" && parsed.reason) {
            Queue.offerUnsafe(refusedQueue, {
              ...(parsed.id ? { id: parsed.id } : {}),
              reason: parsed.reason,
            });
          }
        });
        const sessionFiber = yield* runLinkSocketSession({
          linkId: "oversized-test",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: { onMessage: () => Effect.succeed("delivered") },
          onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        yield* awaitReadyOrExit(ready, sessionFiber);

        // Message > 16 KiB -> refused { id, reason: "size" }, socket stays open.
        yield* pair.b.socket.send(
          JSON.stringify({
            t: "msg",
            id: "too-big-msg",
            text: "a".repeat(LINK_LIMITS.messageBytes + 1),
            sentAt: "2026-11-29T20:00:00.000Z",
          }),
        );
        expect(yield* Queue.take(refusedQueue)).toEqual({ id: "too-big-msg", reason: "size" });

        // Frame > 200 KiB -> refused { reason: "size" } and socket closes 1009.
        yield* pair.b.socket.send("x".repeat(LINK_LIMITS.frameBytes + 10));
        expect(yield* Queue.take(refusedQueue)).toEqual({ reason: "size" });
        const oversizedClose = yield* Fiber.join(sessionFiber);
        expect(oversizedClose.closeCode).toBe(1009);

        // 2. Pending -> notifyHostApproved transition + L7a file request round-trip.
        const dialerActive = yield* Deferred.make<void>();
        const hostGotQueued = yield* Deferred.make<string>();
        const hostRuntime = yield* makeLinkRuntime({
          stateDir: hostDir,
          transport,
          messageSeam: {
            onMessage: (_id, frame) =>
              Deferred.succeed(hostGotQueued, frame.text).pipe(Effect.as("delivered" as const)),
          },
          fileSeam: {
            onFileRequest: (_id, frame) =>
              frame.op === "list"
                ? Effect.succeed({
                    ok: true,
                    result: {
                      entries: [{ path: "README.md", kind: "file", size: 12 }],
                      truncated: false,
                    },
                  })
                : Effect.succeed({ ok: false, error: "denied" }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, hostSecrets.service));

        const dialerRuntime = yield* makeLinkRuntime({
          stateDir: dialerDir,
          transport,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkStateChanged: (_id, snap) =>
              snap.state === "active"
                ? Deferred.succeed(dialerActive, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service));

        yield* dialerRuntime.acceptInvite({
          linkId: "link-approve-file",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-extra`,
          localFacts: DIALER_FACTS,
        });
        const conn = yield* hostServer.takeConnection;
        yield* hostRuntime.attachHostSocket({
          linkId: "link-approve-file",
          socket: conn.wire,
          initialState: "pending",
          matchCode: "4821",
          localFacts: HOST_FACTS,
        });

        // Message sent while pending is queued; file request while pending returns immediate offline.
        const queued = yield* dialerRuntime.sendMessage("link-approve-file", "hello after approve");
        expect(queued.delivery).toBe("queued");
        expect(
          yield* dialerRuntime.sendFileRequest("link-approve-file", { op: "list", args: {} }),
        ).toEqual({ ok: false, error: "offline" });

        // Host approves -> dialer becomes active, queued message flushes, file request succeeds!
        yield* hostRuntime.notifyHostApproved("link-approve-file");
        yield* Deferred.await(dialerActive);
        expect(yield* Deferred.await(hostGotQueued)).toBe("hello after approve");

        const listRes = yield* dialerRuntime.sendFileRequest("link-approve-file", {
          op: "list",
          args: {},
        });
        expect(listRes).toEqual({
          ok: true,
          result: {
            entries: [{ path: "README.md", kind: "file", size: 12 }],
            truncated: false,
          },
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "offline unlink queues unlink frame, delivers it upon reconnect, and then removes the credential (§6.9)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-off-unlink-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "invite-secret-off-unlink",
          validToken: "token-off-unlink-1",
          autoWelcome: { status: "active" },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const active = yield* Deferred.make<void>();
        const offline = yield* Deferred.make<void>();
        const endedState = yield* Deferred.make<void>();
        const allowReconnect = yield* Deferred.make<void>();
        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          waitBeforeReconnect: () => Deferred.await(allowReconnect),
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkStateChanged: (_id, snap) =>
              Effect.gen(function* () {
                if (snap.state === "active") yield* Deferred.succeed(active, undefined);
                if (snap.offlineSince !== undefined) yield* Deferred.succeed(offline, undefined);
                if (snap.state === "ended") yield* Deferred.succeed(endedState, undefined);
              }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* runtime.acceptInvite({
          linkId: "link-off-unlink",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-off-unlink`,
          localFacts: DIALER_FACTS,
        });
        yield* host.takeConnection;
        yield* Deferred.await(active);

        // Host goes offline; wait for dialer to observe disconnect, then unlink while offline.
        yield* host.closeAllConnections();
        yield* Deferred.await(offline);
        yield* runtime.unlink("link-off-unlink", "user-unlinked-offline");
        expect((yield* runtime.getLink("link-off-unlink"))?.state).toBe("unlinking");
        expect(secrets.has(linkCredentialSecretName("link-off-unlink"))).toBe(true);

        // Host returns -> dialer reconnects, delivers queued unlink, closes, deletes credential, marks ended.
        yield* Deferred.succeed(allowReconnect, undefined);
        const conn2 = yield* host.takeConnection;
        const firstFrame = yield* conn2.waitForMessage();
        expect(JSON.parse(firstFrame)).toEqual({ t: "unlink", reason: "user-unlinked-offline" });
        yield* conn2.waitForClose();
        yield* Deferred.await(endedState);
        expect(secrets.has(linkCredentialSecretName("link-off-unlink"))).toBe(false);
        expect((yield* runtime.getLink("link-off-unlink"))?.state).toBe("ended");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "C1: role-by-frame-by-state table rejects wrong-role and pending-disallowed frames as malformed and closes at 10",
    () =>
      Effect.gen(function* () {
        // Verify single policy table invariants across roles and states.
        const sampleFrames: Record<keyof typeof LINK_FRAME_POLICY, LinkFrame> = {
          hello: { t: "hello", proto: "sshcode-link", versions: [1], caps: [], build: "test" },
          welcome: { t: "welcome", v: 1, caps: [], status: "active" },
          approved: { t: "approved" },
          facts: { t: "facts", rev: 1, name: "Peer", working: false },
          msg: { t: "msg", id: "m1", text: "hi", sentAt: "2026-11-29T00:00:00Z" },
          ack: { t: "ack", id: "m1", status: "delivered" },
          refused: { t: "refused", id: "m1", reason: "rate" },
          file: { t: "file", id: "f1", op: "list", args: {} },
          "file-res": {
            t: "file-res",
            id: "f1",
            ok: true,
            result: { entries: [], truncated: false },
          },
          unlink: { t: "unlink" },
          ping: { t: "ping", n: 1 },
          pong: { t: "pong", n: 1 },
        };

        // Host can NEVER receive welcome or approved in any state.
        for (const state of ["pending", "active", "unlinking", "ended"] as const) {
          expect(evaluateLinkFramePolicy(sampleFrames.welcome, "host", state)).toBe("malformed");
          expect(evaluateLinkFramePolicy(sampleFrames.approved, "host", state)).toBe("malformed");
          expect(evaluateLinkFramePolicy(sampleFrames.hello, "dialer", state)).toBe("malformed");
        }
        // Dialer accepts approved only while pending; facts only while active.
        expect(evaluateLinkFramePolicy(sampleFrames.approved, "dialer", "pending")).toBe("allow");
        expect(evaluateLinkFramePolicy(sampleFrames.approved, "dialer", "active")).toBe(
          "malformed",
        );
        expect(evaluateLinkFramePolicy(sampleFrames.facts, "dialer", "pending")).toBe("malformed");
        expect(evaluateLinkFramePolicy(sampleFrames.facts, "host", "pending")).toBe("allow");
        // Pending refused only permits protocol-level version/ended, never per-message refusals.
        expect(
          evaluateLinkFramePolicy({ t: "refused", reason: "version" }, "host", "pending"),
        ).toBe("allow");
        expect(
          evaluateLinkFramePolicy({ t: "refused", reason: "ended" }, "dialer", "pending"),
        ).toBe("allow");
        expect(evaluateLinkFramePolicy({ t: "refused", reason: "ended" }, "host", "pending")).toBe(
          "malformed",
        );
        expect(evaluateLinkFramePolicy(sampleFrames.refused, "host", "pending")).toBe("malformed");
        expect(evaluateLinkFramePolicy(sampleFrames.ack, "host", "pending")).toBe("malformed");
        expect(evaluateLinkFramePolicy(sampleFrames["file-res"], "host", "pending")).toBe(
          "malformed",
        );
        expect(evaluateLinkFramePolicy(sampleFrames.msg, "host", "pending")).toBe(
          "refuse-policy-and-malformed",
        );
        expect(evaluateLinkFramePolicy(sampleFrames.file, "host", "pending")).toBe(
          "refuse-policy-and-malformed",
        );

        // Live session: 10 disallowed frames from a pending dialer close host socket with 1008 and change nothing.
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const ready = yield* Deferred.make<void>();
        let mutations = 0;
        const fiber = yield* runLinkSocketSession({
          linkId: "c1-pending-malformed",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "pending",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: {
            onApproved: () => Effect.sync(() => void (mutations += 1)),
            onWelcome: () => Effect.sync(() => void (mutations += 1)),
            onAck: () => Effect.sync(() => void (mutations += 1)),
            onRefused: () => Effect.sync(() => void (mutations += 1)),
            onFileResponse: () => Effect.sync(() => void (mutations += 1)),
            onActivity: () => Effect.sync(() => void (mutations += 1)),
          },
          onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        yield* awaitReadyOrExit(ready, fiber);

        const forbiddenWhilePending = [
          { t: "approved" },
          { t: "welcome", v: 1, caps: [], status: "active" },
          { t: "ack", id: "fake-1", status: "delivered" },
          { t: "refused", id: "fake-2", reason: "rate" },
          { t: "file-res", id: "f1", ok: false, error: "denied" },
          { t: "approved" },
          { t: "welcome", v: 1, caps: [], status: "pending", matchCode: "0000" },
          { t: "ack", id: "fake-3", status: "held" },
          { t: "refused", reason: "rate" },
          { t: "approved" },
        ];
        for (const bad of forbiddenWhilePending) {
          yield* pair.b.socket.send(JSON.stringify(bad));
        }
        const closed = yield* Fiber.join(fiber);
        expect(closed.closeCode).toBe(1008);
        expect(mutations).toBe(0);

        // Duplicate `hello` on the same host socket also counts as malformed and closes at 10.
        const pairDup = makeInMemoryWirePair();
        const readyDup = yield* Deferred.make<void>();
        let hellosSeen = 0;
        const dupFiber = yield* runLinkSocketSession({
          linkId: "c1-dup-hello",
          role: "host",
          socket: pairDup.a.socket,
          registry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          callbacks: {
            onHello: () => Effect.sync(() => void (hellosSeen += 1)),
          },
          onRegistered: () => Deferred.succeed(readyDup, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);
        yield* awaitReadyOrExit(readyDup, dupFiber);

        for (let i = 0; i < LINK_LIMITS.malformedFramesPerMinute + 1; i++) {
          yield* pairDup.b.socket.send(
            JSON.stringify({
              t: "hello",
              proto: "sshcode-link",
              versions: [1],
              caps: [],
              build: "x",
            }),
          );
        }
        const dupClosed = yield* Fiber.join(dupFiber);
        expect(dupClosed.closeCode).toBe(1008);
        expect(hellosSeen).toBe(1);
      }),
  );

  it.effect(
    "H1: message rate limits (30 / 10 min and 300 / day) persist across restarts from a single store source of truth",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-h1-msg-restart-" });
        const secrets = makeMemorySecretStore();
        const unusedTransport = makeLiveLinkDialerTransport({
          addressChecker: async () => undefined,
        });
        let delivered = 0;

        // Phase 1: deliver 20 messages, then shut down runtime.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeLinkRuntime({
              stateDir,
              transport: unusedTransport,
              counterFlushIntervalMs: 0,
              messageSeam: {
                onMessage: () =>
                  Effect.sync(() => {
                    delivered += 1;
                    return "delivered" as const;
                  }),
              },
            }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

            const pair = makeInMemoryWirePair();
            const replies = yield* Queue.unbounded<Record<string, unknown>>();
            pair.b.socket.onMessage((data) => {
              if (typeof data === "string") {
                Queue.offerUnsafe(replies, JSON.parse(data) as Record<string, unknown>);
              }
            });
            yield* host.attachHostSocket({
              linkId: "link-h1-msg",
              socket: pair.a.socket,
              initialState: "active",
              localFacts: HOST_FACTS,
            });
            for (let i = 0; i < 20; i++) {
              if (i > 0 && i % 10 === 0) yield* TestClock.adjust("1500 millis");
              yield* pair.b.socket.send(
                JSON.stringify({
                  t: "msg",
                  id: `p1-${i}`,
                  text: `phase1 ${i}`,
                  sentAt: "2026-11-29T00:00:00Z",
                }),
              );
              expect((yield* Queue.take(replies)).t).toBe("ack");
            }
          }),
        );
        expect(delivered).toBe(20);

        // Phase 2: boot new runtime on same stateDir -> only 10 more allowed in this 10-min window,
        // and total capped at 300/day across 10-min windows.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeLinkRuntime({
              stateDir,
              transport: unusedTransport,
              counterFlushIntervalMs: 0,
              messageSeam: {
                onMessage: () =>
                  Effect.sync(() => {
                    delivered += 1;
                    return "delivered" as const;
                  }),
              },
            }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

            const pair = makeInMemoryWirePair();
            const replies = yield* Queue.unbounded<Record<string, unknown>>();
            pair.b.socket.onMessage((data) => {
              if (typeof data === "string") {
                Queue.offerUnsafe(replies, JSON.parse(data) as Record<string, unknown>);
              }
            });
            yield* host.attachHostSocket({
              linkId: "link-h1-msg",
              socket: pair.a.socket,
              initialState: "active",
              localFacts: HOST_FACTS,
            });

            // 15 more in the same 10-minute window -> 10 ack, 5 refused rate.
            let refusedWindow = 0;
            for (let i = 0; i < 15; i++) {
              if (i % 10 === 0) yield* TestClock.adjust("1500 millis");
              yield* pair.b.socket.send(
                JSON.stringify({
                  t: "msg",
                  id: `p2-w0-${i}`,
                  text: `phase2 ${i}`,
                  sentAt: "2026-11-29T00:00:00Z",
                }),
              );
              const reply = yield* Queue.take(replies);
              if (reply.t === "refused" && reply.reason === "rate") refusedWindow += 1;
            }
            expect(delivered).toBe(LINK_LIMITS.messagesPerWindow);
            expect(refusedWindow).toBe(5);

            // Send 9 more 10-minute windows of 30 messages each -> reaches 300/day.
            for (let batch = 1; batch < 10; batch++) {
              yield* TestClock.adjust("11 minutes");
              for (let i = 0; i < LINK_LIMITS.messagesPerWindow; i++) {
                if (i > 0 && i % 10 === 0) yield* TestClock.adjust("1500 millis");
                yield* pair.b.socket.send(
                  JSON.stringify({
                    t: "msg",
                    id: `p2-b${batch}-${i}`,
                    text: `b${batch} ${i}`,
                    sentAt: "2026-11-29T00:00:00Z",
                  }),
                );
                expect((yield* Queue.take(replies)).t).toBe("ack");
              }
            }
            expect(delivered).toBe(LINK_LIMITS.messagesPerDay);

            // Advance 11 minutes (10-min window is completely empty, but 300/day is full!) -> refused rate!
            yield* TestClock.adjust("11 minutes");
            yield* pair.b.socket.send(
              JSON.stringify({
                t: "msg",
                id: "p2-day-over",
                text: "301st message today",
                sentAt: "2026-11-29T00:00:00Z",
              }),
            );
            expect(yield* Queue.take(replies)).toEqual({
              t: "refused",
              id: "p2-day-over",
              reason: "rate",
            });
            expect(delivered).toBe(LINK_LIMITS.messagesPerDay);

            // Advance past 24 hours from batch 0 -> daily quota frees up and next message succeeds.
            yield* TestClock.adjust("23 hours");
            yield* pair.b.socket.send(
              JSON.stringify({
                t: "msg",
                id: "p2-next-day",
                text: "next day ok",
                sentAt: "2026-11-30T00:00:00Z",
              }),
            );
            expect((yield* Queue.take(replies)).t).toBe("ack");
            expect(delivered).toBe(LINK_LIMITS.messagesPerDay + 1);
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "H1: file-op rate limits (60/min and 1,200/day) persist across restarts via shutdown flush",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-h1-file-restart-" });
        const secrets = makeMemorySecretStore();
        const unusedTransport = makeLiveLinkDialerTransport({
          addressChecker: async () => undefined,
        });
        let executed = 0;

        // Phase 1: run 40 file ops, then shut down runtime (finalizer flushes dirty counters).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeLinkRuntime({
              stateDir,
              transport: unusedTransport,
              counterFlushIntervalMs: 0,
              messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
              fileSeam: {
                onFileRequest: () =>
                  Effect.sync(() => {
                    executed += 1;
                    return { ok: true as const, result: { entries: [], truncated: false } };
                  }),
              },
            }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

            const pair = makeInMemoryWirePair();
            const replies = yield* Queue.unbounded<Record<string, unknown>>();
            pair.b.socket.onMessage((data) => {
              if (typeof data === "string") {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                if (parsed.t === "file-res") Queue.offerUnsafe(replies, parsed);
              }
            });
            yield* host.attachHostSocket({
              linkId: "link-h1-file",
              socket: pair.a.socket,
              initialState: "active",
              localFacts: HOST_FACTS,
            });
            for (let i = 0; i < 40; i++) {
              if (i > 0 && i % 15 === 0) yield* TestClock.adjust("1500 millis");
              yield* pair.b.socket.send(
                JSON.stringify({ t: "file", id: `fp1-${i}`, op: "list", args: {} }),
              );
              expect((yield* Queue.take(replies)).ok).toBe(true);
            }
          }),
        );
        expect(executed).toBe(40);

        // Phase 2: restart runtime -> only 20 more allowed in the same minute, and capped at 1,200/day.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeLinkRuntime({
              stateDir,
              transport: unusedTransport,
              counterFlushIntervalMs: 0,
              messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
              fileSeam: {
                onFileRequest: () =>
                  Effect.sync(() => {
                    executed += 1;
                    return { ok: true as const, result: { entries: [], truncated: false } };
                  }),
              },
            }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

            const pair = makeInMemoryWirePair();
            const replies = yield* Queue.unbounded<Record<string, unknown>>();
            pair.b.socket.onMessage((data) => {
              if (typeof data === "string") {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                if (parsed.t === "file-res") Queue.offerUnsafe(replies, parsed);
              }
            });
            yield* host.attachHostSocket({
              linkId: "link-h1-file",
              socket: pair.a.socket,
              initialState: "active",
              localFacts: HOST_FACTS,
            });

            let limitedMin = 0;
            for (let i = 0; i < 25; i++) {
              if (i % 15 === 0) yield* TestClock.adjust("1500 millis");
              yield* pair.b.socket.send(
                JSON.stringify({ t: "file", id: `fp2-m0-${i}`, op: "list", args: {} }),
              );
              const reply = yield* Queue.take(replies);
              if (reply.ok === false && reply.error === "rate_limited") limitedMin += 1;
            }
            expect(executed).toBe(LINK_LIMITS.fileOpsPerMinute);
            expect(limitedMin).toBe(5);

            // 19 more 1-minute windows of 60 ops -> reaches 1,200/day.
            for (let min = 1; min < 20; min++) {
              yield* TestClock.adjust("65 seconds");
              for (let i = 0; i < LINK_LIMITS.fileOpsPerMinute; i++) {
                if (i > 0 && i % 15 === 0) yield* TestClock.adjust("1500 millis");
                yield* pair.b.socket.send(
                  JSON.stringify({ t: "file", id: `fp2-m${min}-${i}`, op: "list", args: {} }),
                );
                expect((yield* Queue.take(replies)).ok).toBe(true);
              }
            }
            expect(executed).toBe(LINK_LIMITS.fileOpsPerDay);

            // Advance 65 seconds (per-minute window is empty, daily 1,200 limit is full) -> rate_limited!
            yield* TestClock.adjust("65 seconds");
            yield* pair.b.socket.send(
              JSON.stringify({ t: "file", id: "fp2-day-over", op: "list", args: {} }),
            );
            expect(yield* Queue.take(replies)).toEqual({
              t: "file-res",
              id: "fp2-day-over",
              ok: false,
              error: "rate_limited",
            });
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "H5: bounded inbound queue pauses socket when full, resumes on drain, and closes 1008 if full for 10 s",
    () =>
      Effect.gen(function* () {
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const ready = yield* Deferred.make<void>();
        const block1 = yield* Deferred.make<void>();
        const block2 = yield* Deferred.make<void>();
        const started1 = yield* Deferred.make<void>();
        const started2 = yield* Deferred.make<void>();

        const fiber = yield* runLinkSocketSession({
          linkId: "h5-inbound",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          inboundQueueCapacity: 4,
          backpressureTimeoutMs: 10_000,
          callbacks: {
            onMessage: (frame) =>
              Effect.gen(function* () {
                if (frame.id === "block-1") {
                  yield* Deferred.succeed(started1, undefined);
                  yield* Deferred.await(block1);
                } else if (frame.id === "block-2") {
                  yield* Deferred.succeed(started2, undefined);
                  yield* Deferred.await(block2);
                }
                return "delivered" as const;
              }),
          },
          onRegistered: () => Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);

        yield* awaitReadyOrExit(ready, fiber);

        // 1. Block processLoop on frame 1, fill inbound queue to capacity (4) -> socket pauses.
        yield* pair.b.socket.send(
          JSON.stringify({ t: "msg", id: "block-1", text: "hold", sentAt: "2026-11-29T00:00:00Z" }),
        );
        yield* Deferred.await(started1);
        for (let i = 0; i < 4; i++) {
          yield* pair.b.socket.send(JSON.stringify({ t: "pong", n: i }));
        }
        yield* Effect.yieldNow;
        expect(pair.a.isPaused()).toBe(true);

        // 2. Release before 10 s -> queue drains and socket resumes without closing.
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.succeed(block1, undefined);
        yield* pair.b.socket.send(
          JSON.stringify({
            t: "msg",
            id: "block-2",
            text: "hold2",
            sentAt: "2026-11-29T00:00:00Z",
          }),
        );
        yield* Deferred.await(started2);
        expect(pair.a.isPaused()).toBe(false);

        // 3. Fill inbound queue again and leave full for 10 s -> closes with 1008.
        for (let i = 0; i < 4; i++) {
          yield* pair.b.socket.send(JSON.stringify({ t: "pong", n: 10 + i }));
        }
        yield* Effect.yieldNow;
        expect(pair.a.isPaused()).toBe(true);

        yield* TestClock.adjust("10 seconds");
        const closed = yield* Fiber.join(fiber);
        expect(closed.closeCode).toBe(1008);
      }),
  );

  it.effect(
    "H5: outbound sends above 1 MiB bufferedAmount wait for progress and close 1008 after 10 s without progress",
    () =>
      Effect.gen(function* () {
        const registry = new LinkSocketRegistry();
        const pair = makeInMemoryWirePair();
        const handleDeferred = yield* Deferred.make<LinkSocketSessionHandle>();

        const sessionFiber = yield* runLinkSocketSession({
          linkId: "h5-outbound",
          role: "host",
          socket: pair.a.socket,
          registry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          backpressureTimeoutMs: 10_000,
          outboundHighWaterBytes: LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES,
          callbacks: {},
          onRegistered: (h) => Deferred.succeed(handleDeferred, h).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild);

        const handle = yield* Deferred.await(handleDeferred);
        pair.a.setBufferedAmount(LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES + 64 * 1024);

        const sendFiber = yield* handle.sendFrame({ t: "ping", n: 1 }).pipe(Effect.forkChild);
        // After 6 s, make drain progress (still > 1 MiB) -> resets the 10 s stall timer.
        yield* TestClock.adjust("6 seconds");
        expect(pair.a.isOpen()).toBe(true);
        pair.a.setBufferedAmount(LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES + 32 * 1024);
        yield* TestClock.adjust("6 seconds");
        expect(pair.a.isOpen()).toBe(true);

        // No further progress for 10 s -> send fails and socket closes with 1008.
        yield* TestClock.adjust("10 seconds");
        const sendExit = yield* Fiber.await(sendFiber);
        expect(Exit.isFailure(sendExit)).toBe(true);
        const closed = yield* Fiber.join(sessionFiber);
        expect(closed.closeCode).toBe(1008);
      }),
  );

  it.effect(
    "H5: wrapNodeWebSocket bounds pendingMessages before onMessage attaches and enforces bufferedAmount",
    () =>
      Effect.gen(function* () {
        const emitter = new NodeEvents.EventEmitter();
        let paused = false;
        let closedCode: number | undefined;
        let readyState: number = NodeWS.WebSocket.OPEN;
        let buffered = 0;
        const fakeWs = Object.assign(emitter, {
          get readyState() {
            return readyState;
          },
          get bufferedAmount() {
            return buffered;
          },
          pause: () => {
            paused = true;
          },
          resume: () => {
            paused = false;
          },
          close: (code?: number) => {
            closedCode = code;
            readyState = NodeWS.WebSocket.CLOSED;
            emitter.emit("close", code ?? 1000, Buffer.from(""));
          },
          send: (_data: string, cb?: (err?: Error) => void) => cb?.(),
        }) as unknown as NodeWS.WebSocket;

        wrapNodeWebSocket(fakeWs, {
          maxPendingMessages: 4,
          outboundHighWaterBytes: LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES,
          backpressureTimeoutMs: 10_000,
        });

        // 4 messages before onMessage attaches -> pauses ws.
        for (let i = 0; i < 4; i++) {
          emitter.emit("message", JSON.stringify({ t: "pong", n: i }), false);
        }
        expect(paused).toBe(true);
        expect(closedCode).toBeUndefined();

        // 5th message while still unattached -> closes with 1008 instead of growing pendingMessages.
        emitter.emit("message", JSON.stringify({ t: "pong", n: 4 }), false);
        expect(closedCode).toBe(1008);

        // Separate fake ws for outbound bufferedAmount > 1 MiB timeout -> closes with 1008.
        const emitter2 = new NodeEvents.EventEmitter();
        let closedCode2: number | undefined;
        let readyState2: number = NodeWS.WebSocket.OPEN;
        buffered = LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES + 1024;
        const fakeWs2 = Object.assign(emitter2, {
          get readyState() {
            return readyState2;
          },
          get bufferedAmount() {
            return buffered;
          },
          pause: () => {},
          resume: () => {},
          close: (code?: number) => {
            closedCode2 = code;
            readyState2 = NodeWS.WebSocket.CLOSED;
            emitter2.emit("close", code ?? 1000, Buffer.from(""));
          },
          send: (_data: string, cb?: (err?: Error) => void) => cb?.(),
        }) as unknown as NodeWS.WebSocket;

        const wire2 = wrapNodeWebSocket(fakeWs2, {
          outboundHighWaterBytes: LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES,
          backpressureTimeoutMs: 10_000,
        });
        const sendFiber = yield* wire2.send("hello").pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const exit = yield* Fiber.await(sendFiber);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(closedCode2).toBe(1008);
      }),
  );

  it.live(
    "M1: notifyHostApproved, sendFacts, attachHostSocket, offline encryption unlink, and startup enforce require=on|locked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-m1-all-" });
        const secrets = makeMemorySecretStore();
        const unusedTransport = makeLiveLinkDialerTransport({
          addressChecker: async () => undefined,
        });
        const requireRef = yield* Ref.make<LinkRequireState>("off");
        const gate: LinkRequireGate = {
          requireState: Ref.get(requireRef),
          changes: Stream.empty,
        };

        const runtime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/live`,
          transport: unusedTransport,
          requireGate: gate,
          messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        // 1. Pending host link: flip require to "locked" -> notifyHostApproved must NOT approve or send approved.
        const pair = makeInMemoryWirePair();
        const frames: Array<Record<string, unknown>> = [];
        pair.b.socket.onMessage((data) => {
          if (typeof data === "string") frames.push(JSON.parse(data) as Record<string, unknown>);
        });
        yield* runtime.attachHostSocket({
          linkId: "link-m1-approve",
          socket: pair.a.socket,
          initialState: "pending",
          matchCode: "1234",
          localFacts: HOST_FACTS,
        });
        yield* Ref.set(requireRef, "locked");
        yield* runtime.notifyHostApproved("link-m1-approve");
        yield* Effect.yieldNow;
        expect(frames.some((f) => f.t === "approved")).toBe(false);
        expect((yield* runtime.getLink("link-m1-approve"))?.state).toBe("ended");
        expect((yield* runtime.getLink("link-m1-approve"))?.endedReason).toBe(
          "local-encryption-required",
        );

        // 2. attachHostSocket on an ended link closes socket even when require turns back off.
        yield* Ref.set(requireRef, "off");
        const endedPair = makeInMemoryWirePair();
        yield* runtime.attachHostSocket({
          linkId: "link-m1-approve",
          socket: endedPair.a.socket,
          initialState: "active",
        });
        expect(endedPair.a.isOpen()).toBe(false);
        expect(yield* runtime.isConnected("link-m1-approve")).toBe(false);

        // 3. Offline dialer unlink("encryption") ends immediately and deletes credential without redialing.
        const host = yield* makeFakeLinkHost({
          validSecret: "sec-m1-enc",
          validToken: "tok-m1-enc",
          autoWelcome: { status: "active" },
        });
        const dialTransport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const dialGate = yield* makeControllableRequireGate("off");
        const dialActive = yield* Deferred.make<void>();
        const dialOffline = yield* Deferred.make<void>();
        const holdReconnect = yield* Deferred.make<void>();
        const dialRuntime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/dial`,
          transport: dialTransport,
          requireGate: dialGate.gate,
          waitBeforeReconnect: () => Deferred.await(holdReconnect),
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkStateChanged: (_id, snap) =>
              Effect.gen(function* () {
                if (snap.state === "active") yield* Deferred.succeed(dialActive, undefined);
                if (snap.offlineSince !== undefined)
                  yield* Deferred.succeed(dialOffline, undefined);
              }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* dialRuntime.acceptInvite({
          linkId: "link-m1-offline-enc",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=sec-m1-enc`,
          localFacts: DIALER_FACTS,
        });
        yield* host.takeConnection;
        yield* Deferred.await(dialActive);
        yield* host.closeAllConnections();
        yield* Deferred.await(dialOffline);

        yield* dialRuntime.unlink("link-m1-offline-enc", "encryption");
        expect((yield* dialRuntime.getLink("link-m1-offline-enc"))?.state).toBe("ended");
        expect((yield* dialRuntime.getLink("link-m1-offline-enc"))?.endedReason).toBe(
          "local-encryption-required",
        );
        expect(secrets.has(linkCredentialSecretName("link-m1-offline-enc"))).toBe(false);

        // 4. Startup with require="on" ends surviving pending/active links in link-remote.json.
        const bootDir = `${stateDir}/boot-req`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* makeLinkRemoteStore({
              stateDir: bootDir,
              counterFlushIntervalMs: 0,
            });
            yield* store.putLink({
              linkId: "surviving-pending",
              role: "host",
              state: "pending",
              matchCode: "7777",
              createdAt: 1000,
              lastSeenAt: 1000,
              peerCaps: [],
              outbox: [],
              seenMessageIds: [],
              counters: {
                msgWindowTimestamps: [],
                msgDayTimestamps: [],
                fileMinTimestamps: [],
                fileDayTimestamps: [],
              },
            });
          }),
        );
        const endedOnBoot: Array<string> = [];
        const bootRuntime = yield* makeLinkRuntime({
          stateDir: bootDir,
          transport: unusedTransport,
          requireGate: (yield* makeControllableRequireGate("on")).gate,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkEnded: (id, reason) =>
              Effect.sync(() => void endedOnBoot.push(`${id}:${reason}`)),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));
        expect((yield* bootRuntime.getLink("surviving-pending"))?.state).toBe("ended");
        expect(endedOnBoot).toEqual(["surviving-pending:local-encryption-required"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "M2: corrupt link-remote.json boots locked down without crashing and save-error lock-down never deadlocks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-m2-corrupt-" });
        const secrets = makeMemorySecretStore();
        const unusedTransport = makeLiveLinkDialerTransport({
          addressChecker: async () => undefined,
        });

        // 1. Corrupt link-remote.json at startup does not throw from makeLinkRuntime.
        const corruptDir = `${stateDir}/corrupt`;
        NodeFS.mkdirSync(corruptDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(corruptDir, "link-remote.json"), "{not-valid-json", {
          mode: 0o600,
        });
        const lockedRuntime = yield* makeLinkRuntime({
          stateDir: corruptDir,
          transport: unusedTransport,
          messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));
        const err = yield* lockedRuntime.getLink("any").pipe(Effect.flip);
        expect(err.reason).toBe("tampered");

        // 2. Save error inside saveUnlocked triggers onTamper asynchronously without deadlocking on store mutex.
        const saveErrDir = `${stateDir}/save-err`;
        const tampered = yield* Deferred.make<void>();
        // While it saves, link-remote.json becomes a directory, so the rename over it fails with EISDIR.
        const replacedMeanwhile = {
          ...fs,
          rename: (from: string, to: string) =>
            Effect.suspend(() => {
              NodeFS.mkdirSync(to);
              return fs.rename(from, to);
            }),
        } as FileSystem.FileSystem;
        const store = yield* makeLinkRemoteStore({
          stateDir: saveErrDir,
          counterFlushIntervalMs: 0,
          onTamper: Deferred.succeed(tampered, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.provideService(FileSystem.FileSystem, replacedMeanwhile));
        const saveErr = yield* store
          .putLink({
            linkId: "link-err",
            role: "host",
            state: "active",
            createdAt: 1000,
            lastSeenAt: 1000,
            peerCaps: [],
            outbox: [],
            seenMessageIds: [],
            counters: {
              msgWindowTimestamps: [],
              msgDayTimestamps: [],
              fileMinTimestamps: [],
              fileDayTimestamps: [],
            },
          })
          .pipe(Effect.flip);
        expect(saveErr.reason).toBe("io");
        yield* Deferred.await(tampered);
        expect(yield* store.isHealthy).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "L1: dialer receiving incompatible welcome { v: 2 } ends with version-mismatch without reconnecting",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l1-ver-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "sec-l1-ver",
          validToken: "tok-l1-ver",
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const ended = yield* Deferred.make<{ readonly linkId: string; readonly reason: string }>();
        let reconnectWaits = 0;

        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          waitBeforeReconnect: () =>
            Effect.sync(() => {
              reconnectWaits += 1;
            }),
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkEnded: (linkId, reason) =>
              Deferred.succeed(ended, { linkId, reason }).pipe(Effect.asVoid),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* runtime.acceptInvite({
          linkId: "link-v2",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=sec-l1-ver`,
          localFacts: DIALER_FACTS,
        });
        const conn = yield* host.takeConnection;
        yield* conn.waitForMessage(); // hello
        conn.sendFrame({ t: "welcome", v: 2, caps: ["msg/1"], status: "active" });

        const closeInfo = yield* conn.waitForClose();
        expect(closeInfo.code).toBe(1008);
        expect(yield* Deferred.await(ended)).toEqual({
          linkId: "link-v2",
          reason: "version-mismatch",
        });
        expect(
          conn.receivedFrames.some((raw) => {
            const parsed = JSON.parse(raw) as { readonly t?: string; readonly reason?: string };
            return parsed.t === "refused" && parsed.reason === "version";
          }),
        ).toBe(true);
        expect(reconnectWaits).toBe(0);
        expect(host.upgradeRequests.length).toBe(1);
        expect(secrets.has(linkCredentialSecretName("link-v2"))).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "L4: ended links compact seenMessageIds/facts/counters immediately and prune after retention",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-prune-" });
        const secrets = makeMemorySecretStore();
        const unusedTransport = makeLiveLinkDialerTransport({
          addressChecker: async () => undefined,
        });

        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          counterFlushIntervalMs: 0,
          messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        const pair = makeInMemoryWirePair();
        const ack = yield* Deferred.make<void>();
        pair.b.socket.onMessage((data) => {
          if (typeof data === "string" && JSON.parse(data).t === "ack") {
            Deferred.doneUnsafe(ack, Exit.succeed(undefined));
          }
        });
        yield* runtime.attachHostSocket({
          linkId: "link-compact",
          socket: pair.a.socket,
          initialState: "active",
          localFacts: HOST_FACTS,
        });
        yield* pair.b.socket.send(
          JSON.stringify({ t: "facts", rev: 1, name: "Peer", working: false }),
        );
        yield* pair.b.socket.send(
          JSON.stringify({
            t: "msg",
            id: "m-compact-1",
            text: "hi",
            sentAt: "2026-11-29T00:00:00Z",
          }),
        );
        yield* Deferred.await(ack);

        const beforeEnd = yield* runtime.getLink("link-compact");
        expect(beforeEnd?.seenMessageIds.length).toBe(1);
        expect(beforeEnd?.counters.msgWindowTimestamps.length).toBe(1);
        expect(beforeEnd?.peerFacts?.name).toBe("Peer");

        yield* runtime.unlink("link-compact");
        const afterEnd = yield* runtime.getLink("link-compact");
        expect(afterEnd?.state).toBe("ended");
        expect(afterEnd?.endedAt).toBeTypeOf("number");
        expect(afterEnd?.seenMessageIds).toEqual([]);
        expect(afterEnd?.counters.msgWindowTimestamps).toEqual([]);
        expect(afterEnd?.peerFacts).toBeUndefined();
        expect(afterEnd?.localFacts).toBeUndefined();

        // Verify store prunes ended links older than retention while keeping active links.
        const pruneDir = `${stateDir}/prune-store`;
        const store = yield* makeLinkRemoteStore({
          stateDir: pruneDir,
          counterFlushIntervalMs: 0,
          endedLinkRetentionMs: 1_000,
        });
        yield* store.putLink({
          linkId: "old-ended",
          role: "host",
          state: "ended",
          endedReason: "local-unlinked",
          endedAt: 1_000,
          createdAt: 500,
          lastSeenAt: 1_000,
          peerCaps: [],
          outbox: [],
          seenMessageIds: [],
          counters: {
            msgWindowTimestamps: [],
            msgDayTimestamps: [],
            fileMinTimestamps: [],
            fileDayTimestamps: [],
          },
        });
        yield* store.putLink({
          linkId: "still-active",
          role: "host",
          state: "active",
          createdAt: 500,
          lastSeenAt: 1_000,
          peerCaps: [],
          outbox: [],
          seenMessageIds: [],
          counters: {
            msgWindowTimestamps: [],
            msgDayTimestamps: [],
            fileMinTimestamps: [],
            fileDayTimestamps: [],
          },
        });
        const removed = yield* store.pruneEndedLinks(2_500);
        expect(removed).toBe(1);
        expect(yield* store.getLink("old-ended")).toBeUndefined();
        expect((yield* store.getLink("still-active"))?.state).toBe("active");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "offline dialer unlink keeps credential and retries if sending the unlink frame fails on reconnect",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-unlink-retry-" });
        const secrets = makeMemorySecretStore();

        const firstPair = makeInMemoryWirePair();
        const failingPair = makeInMemoryWirePair();
        const thirdPair = makeInMemoryWirePair();

        const firstHelloReceived = yield* Deferred.make<void>();
        const wait1Entered = yield* Deferred.make<void>();
        const gate1 = yield* Deferred.make<void>();
        const failingAttempted = yield* Deferred.make<void>();
        const wait2Entered = yield* Deferred.make<void>();
        const gate2 = yield* Deferred.make<void>();
        const thirdUnlinkReceived = yield* Deferred.make<string>();
        const linkEnded = yield* Deferred.make<void>();

        let dialAttempt = 0;
        const transport: LinkDialerTransport = {
          redeemInvite: () =>
            Effect.succeed({ accessToken: "retry-unlink-token", matchCode: "1234" }),
          openSocket: () =>
            Effect.sync(() => {
              dialAttempt += 1;
              if (dialAttempt === 1) {
                return firstPair.a.socket;
              }
              if (dialAttempt === 2) {
                // Half-open reconnect socket: fails when sending the unlink frame.
                return {
                  ...failingPair.a.socket,
                  send: () =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(failingAttempted, undefined);
                      return yield* Effect.fail(
                        new LinkSocketSendError({ message: "half-open socket broken" }),
                      );
                    }),
                };
              }
              return thirdPair.a.socket;
            }),
        };

        firstPair.b.socket.onMessage((data) => {
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as { t?: string };
          if (frame.t === "hello") {
            Deferred.doneUnsafe(firstHelloReceived, Exit.succeed(undefined));
          }
        });
        thirdPair.b.socket.onMessage((data) => {
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as { t?: string; reason?: string };
          if (frame.t === "unlink") {
            Deferred.doneUnsafe(thirdUnlinkReceived, Exit.succeed(frame.reason ?? ""));
          }
        });

        let waitCount = 0;
        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          counterFlushIntervalMs: 0,
          waitBeforeReconnect: () => {
            waitCount += 1;
            return waitCount === 1
              ? Deferred.succeed(wait1Entered, undefined).pipe(
                  Effect.andThen(Deferred.await(gate1)),
                )
              : Deferred.succeed(wait2Entered, undefined).pipe(
                  Effect.andThen(Deferred.await(gate2)),
                );
          },
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkStateChanged: (_id, snap) =>
              snap.state === "ended" ? Deferred.succeed(linkEnded, undefined) : Effect.void,
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* runtime.acceptInvite({
          linkId: "link-unlink-retry",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-unlink`,
          localFacts: DIALER_FACTS,
        });
        yield* Deferred.await(firstHelloReceived);

        // Drop the first socket so the dialer goes offline and pauses before reconnect #2.
        yield* firstPair.b.socket.close(1006, "dropped");
        yield* Deferred.await(wait1Entered);

        // Unlink while offline: transitions to "unlinking" and keeps the credential.
        yield* runtime.unlink("link-unlink-retry", "user-requested");
        expect((yield* runtime.getLink("link-unlink-retry"))?.state).toBe("unlinking");
        expect(secrets.has(linkCredentialSecretName("link-unlink-retry"))).toBe(true);

        // Reconnect attempt #2 fails to send the unlink frame: credential must stay, state remains "unlinking".
        yield* Deferred.succeed(gate1, undefined);
        yield* Deferred.await(failingAttempted);
        yield* Deferred.await(wait2Entered);
        expect((yield* runtime.getLink("link-unlink-retry"))?.state).toBe("unlinking");
        expect(secrets.has(linkCredentialSecretName("link-unlink-retry"))).toBe(true);

        // Reconnect attempt #3 succeeds: peer receives the unlink frame, credential is deleted, link ends.
        yield* Deferred.succeed(gate2, undefined);
        const reason = yield* Deferred.await(thirdUnlinkReceived);
        yield* Deferred.await(linkEnded);
        expect(reason).toBe("user-requested");
        expect(dialAttempt).toBe(3);
        expect((yield* runtime.getLink("link-unlink-retry"))?.state).toBe("ended");
        expect((yield* runtime.getLink("link-unlink-retry"))?.endedReason).toBe("local-unlinked");
        expect(secrets.has(linkCredentialSecretName("link-unlink-retry"))).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "keepalive sends ping after idle silence, stays open when pong arrives, and closes half-open zombie sockets on timeout",
    () =>
      Effect.gen(function* () {
        // 1. Live peer replies pong -> session stays healthy across multiple idle windows.
        const livePair = makeInMemoryWirePair();
        const pingsReceived: Array<number> = [];
        livePair.b.socket.onMessage((data) => {
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as { t?: string; n?: number };
          if (frame.t === "ping" && typeof frame.n === "number") {
            pingsReceived.push(frame.n);
            livePair.b.socket.send(JSON.stringify({ t: "pong", n: frame.n })).pipe(Effect.runSync);
          }
        });
        const liveRegistry = new LinkSocketRegistry();
        const liveFiber = yield* runLinkSocketSession({
          linkId: "keepalive-live",
          role: "dialer",
          socket: livePair.a.socket,
          registry: liveRegistry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          keepaliveIntervalMs: 30_000,
          keepaliveTimeoutMs: 10_000,
          callbacks: {},
        }).pipe(Effect.forkChild);

        yield* TestClock.adjust("29 seconds");
        expect(pingsReceived).toEqual([]);
        yield* TestClock.adjust("1 second");
        expect(pingsReceived).toEqual([1]);
        // Waiting past keepaliveTimeoutMs does NOT close because pong arrived.
        yield* TestClock.adjust("15 seconds");
        expect(livePair.a.socket.isOpen()).toBe(true);
        // After another 15s (30s total since pong), a second ping goes out and is answered.
        yield* TestClock.adjust("15 seconds");
        expect(pingsReceived).toEqual([1, 2]);
        expect(livePair.a.socket.isOpen()).toBe(true);
        yield* livePair.a.socket.close(1000, "done");
        yield* Fiber.join(liveFiber);

        // 2. Half-open blackhole peer drops pings silently -> closes with 1001 after interval + timeout.
        const zombiePair = makeInMemoryWirePair();
        const zombiePings: Array<number> = [];
        zombiePair.b.socket.onMessage((data) => {
          if (typeof data !== "string") return;
          const frame = JSON.parse(data) as { t?: string; n?: number };
          if (frame.t === "ping" && typeof frame.n === "number") zombiePings.push(frame.n);
          // Deliberately do NOT reply pong (simulates NAT/Cloudflare silent blackhole).
        });
        const zombieRegistry = new LinkSocketRegistry();
        const zombieFiber = yield* runLinkSocketSession({
          linkId: "keepalive-zombie",
          role: "dialer",
          socket: zombiePair.a.socket,
          registry: zombieRegistry,
          getLinkState: () => "active",
          lookupSeenMessage: () => undefined,
          recordSeenMessage: () => Effect.void,
          checkMessageRate: () => true,
          checkFileOpRate: () => true,
          keepaliveIntervalMs: 30_000,
          keepaliveTimeoutMs: 10_000,
          callbacks: {},
        }).pipe(Effect.forkChild);

        yield* TestClock.adjust("30 seconds");
        expect(zombiePings).toEqual([1]);
        expect(zombiePair.a.socket.isOpen()).toBe(true);
        yield* TestClock.adjust("9 seconds");
        expect(zombiePair.a.socket.isOpen()).toBe(true);
        yield* TestClock.adjust("1 second");
        const zombieResult = yield* Fiber.join(zombieFiber);
        expect(zombieResult.closeCode).toBe(1001);
        expect(zombieResult.closeReason).toBe("Keepalive timeout");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "messages the peer has no room for yet wait their turn and all arrive, in order and once",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-rate-host-" });
        const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-rate-dialer-" });
        const pair1 = makeInMemoryWirePair();
        const pair2 = makeInMemoryWirePair();
        const reconnectWaitEntered = yield* Deferred.make<void>();
        const reconnectGate = yield* Deferred.make<void>();
        const dialerActive = yield* Deferred.make<void>();
        const delivered = yield* Queue.unbounded<string>();
        const told = yield* Queue.unbounded<string>();
        let refusals = 0;
        let dialCount = 0;
        const transport: LinkDialerTransport = {
          redeemInvite: () => Effect.succeed({ accessToken: "rate-token", matchCode: "4321" }),
          openSocket: () =>
            Effect.sync(() => {
              dialCount += 1;
              return dialCount === 1 ? pair1.a.socket : pair2.a.socket;
            }),
        };
        const hostRuntime = yield* makeLinkRuntime({
          stateDir: hostDir,
          transport,
          counterFlushIntervalMs: 0,
          messageSeam: {
            onMessage: (_linkId, frame) =>
              Queue.offer(delivered, frame.id).pipe(Effect.as("delivered" as const)),
          },
        }).pipe(
          Effect.provideService(
            ServerSecretStore.ServerSecretStore,
            makeMemorySecretStore().service,
          ),
        );
        const dialerRuntime = yield* makeLinkRuntime({
          stateDir: dialerDir,
          transport,
          counterFlushIntervalMs: 0,
          waitBeforeReconnect: () =>
            Deferred.succeed(reconnectWaitEntered, undefined).pipe(
              Effect.andThen(Deferred.await(reconnectGate)),
            ),
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onMessageRefused: (_linkId, _id, reason) => {
              refusals += 1;
              return Queue.offer(told, reason).pipe(Effect.asVoid);
            },
            onLinkStateChanged: (_id, snap) =>
              snap.state === "active" && snap.offlineSince === undefined
                ? Deferred.succeed(dialerActive, undefined)
                : Effect.void,
          },
        }).pipe(
          Effect.provideService(
            ServerSecretStore.ServerSecretStore,
            makeMemorySecretStore().service,
          ),
        );
        const attach = (socket: typeof pair1.b.socket) =>
          hostRuntime.attachHostSocket({
            linkId: "link-rate",
            socket,
            initialState: "active",
            localFacts: HOST_FACTS,
          });
        yield* attach(pair1.b.socket);
        yield* dialerRuntime.acceptInvite({
          linkId: "link-rate",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-rate`,
          localFacts: DIALER_FACTS,
        });
        yield* Deferred.await(dialerActive);

        // The other computer goes away and more messages wait than it takes in ten minutes.
        yield* pair1.b.socket.close(1006, "offline");
        yield* Deferred.await(reconnectWaitEntered);
        const waiting = Array.from(
          { length: LINK_LIMITS.messagesPerWindow + 12 },
          (_, index) => `queued-${index}`,
        );
        for (const id of waiting) yield* dialerRuntime.sendMessage("link-rate", id, id);
        yield* attach(pair2.b.socket);
        yield* Deferred.succeed(reconnectGate, undefined);

        const arrived: Array<string> = [];
        const arrive = (count: number) =>
          Effect.gen(function* () {
            for (let index = 0; index < count; index++) arrived.push(yield* Queue.take(delivered));
          });
        yield* arrive(10);
        yield* TestClock.adjust("1050 millis");
        yield* arrive(10);
        yield* TestClock.adjust("1050 millis");
        yield* arrive(10);
        yield* TestClock.adjust("1050 millis");
        expect(yield* Queue.take(told)).toBe("rate");
        expect((yield* dialerRuntime.getLink("link-rate"))?.outbox.map(({ id }) => id)).toEqual(
          waiting.slice(LINK_LIMITS.messagesPerWindow),
        );

        // One written meanwhile lines up behind them.
        const fresh = yield* dialerRuntime.sendMessage("link-rate", "fresh", "fresh");
        expect(fresh.delivery).toBe("queued");

        // It asks again now and then, says so only once, and goes on once there is room.
        for (let minute = 0; minute < 12; minute += 1) yield* TestClock.adjust("1 minute");
        yield* arrive(1);
        yield* TestClock.adjust("1050 millis");
        yield* arrive(10);
        yield* TestClock.adjust("1050 millis");
        yield* arrive(2);
        expect(arrived).toEqual([...waiting, "fresh"]);
        expect(yield* Queue.size(delivered)).toBe(0);
        expect(refusals).toBe(1);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "paced outbox flush stays under 20 frames/s without 1008 close and preserves FIFO order for sends during flush",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-pace-host-" });
        const dialerDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-pace-dialer-" });
        const hostSecrets = makeMemorySecretStore();
        const dialerSecrets = makeMemorySecretStore();

        const pair1 = makeInMemoryWirePair();
        const pair2 = makeInMemoryWirePair();
        const reconnectWaitEntered = yield* Deferred.make<void>();
        const reconnectGate = yield* Deferred.make<void>();
        const dialerActive = yield* Deferred.make<void>();
        const hostDelivered: Array<string> = [];
        const batch1Delivered = yield* Deferred.make<void>();
        const batch2Delivered = yield* Deferred.make<void>();
        const allQueuedAndFreshDelivered = yield* Deferred.make<void>();
        const postFlushDelivered = yield* Deferred.make<void>();

        let dialCount = 0;
        const dialerTransport: LinkDialerTransport = {
          redeemInvite: () => Effect.succeed({ accessToken: "pace-token", matchCode: "4321" }),
          openSocket: () =>
            Effect.sync(() => {
              dialCount += 1;
              return dialCount === 1 ? pair1.a.socket : pair2.a.socket;
            }),
        };

        const hostRuntime = yield* makeLinkRuntime({
          stateDir: hostDir,
          transport: dialerTransport,
          counterFlushIntervalMs: 0,
          messageSeam: {
            onMessage: (_linkId, frame) =>
              Effect.gen(function* () {
                hostDelivered.push(frame.id);
                if (hostDelivered.length === 10)
                  yield* Deferred.succeed(batch1Delivered, undefined);
                if (hostDelivered.length === 20)
                  yield* Deferred.succeed(batch2Delivered, undefined);
                if (hostDelivered.length === 26)
                  yield* Deferred.succeed(allQueuedAndFreshDelivered, undefined);
                if (hostDelivered.length === 27)
                  yield* Deferred.succeed(postFlushDelivered, undefined);
                return "delivered" as const;
              }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, hostSecrets.service));

        const dialerRuntime = yield* makeLinkRuntime({
          stateDir: dialerDir,
          transport: dialerTransport,
          counterFlushIntervalMs: 0,
          waitBeforeReconnect: () =>
            Deferred.succeed(reconnectWaitEntered, undefined).pipe(
              Effect.andThen(Deferred.await(reconnectGate)),
            ),
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkStateChanged: (_id, snap) =>
              snap.state === "active" && snap.offlineSince === undefined
                ? Deferred.succeed(dialerActive, undefined)
                : Effect.void,
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, dialerSecrets.service));

        // 1. Initial connect and active handshake (attach host side first so it sees dialer's hello).
        yield* hostRuntime.attachHostSocket({
          linkId: "link-pace",
          socket: pair1.b.socket,
          initialState: "active",
          localFacts: HOST_FACTS,
        });
        yield* dialerRuntime.acceptInvite({
          linkId: "link-pace",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-pace`,
          localFacts: DIALER_FACTS,
        });
        yield* Deferred.await(dialerActive);

        // 2. Drop socket and queue 25 messages while offline (exceeds 20 frames/s cap if unpaced).
        yield* pair1.b.socket.close(1006, "offline");
        yield* Deferred.await(reconnectWaitEntered);
        for (let i = 0; i < 25; i++) {
          yield* dialerRuntime.sendMessage("link-pace", `queued-${i}`, `queued-${i}`);
        }

        // 3. Reconnect on pair2 and track close codes to verify no 1008 frame-rate disconnect.
        const closeCodes: Array<number> = [];
        pair2.b.socket.onClose((code) => {
          closeCodes.push(code);
        });
        yield* hostRuntime.attachHostSocket({
          linkId: "link-pace",
          socket: pair2.b.socket,
          initialState: "active",
          localFacts: HOST_FACTS,
        });
        yield* Deferred.succeed(reconnectGate, undefined);

        // First batch of 10 goes out immediately.
        yield* Deferred.await(batch1Delivered);
        expect(hostDelivered).toEqual(Array.from({ length: 10 }, (_, i) => `queued-${i}`));

        // Sending a fresh message mid-flush must queue behind queued-10..24 (no overtaking).
        const freshResult = yield* dialerRuntime.sendMessage(
          "link-pace",
          "written during flush",
          "fresh",
        );
        expect(freshResult.delivery).toBe("queued");

        // Second paced batch after 1,050 ms: queued-10..19.
        yield* TestClock.adjust("1050 millis");
        yield* Deferred.await(batch2Delivered);
        expect(hostDelivered).toEqual(Array.from({ length: 20 }, (_, i) => `queued-${i}`));

        // Third paced batch after another 1,050 ms: queued-20..24, followed by "fresh".
        yield* TestClock.adjust("1050 millis");
        yield* Deferred.await(allQueuedAndFreshDelivered);
        expect(hostDelivered).toEqual([
          ...Array.from({ length: 25 }, (_, i) => `queued-${i}`),
          "fresh",
        ]);
        expect(closeCodes).not.toContain(1008);

        // After the paced flush drains, a subsequent send goes directly to the open socket (0 ms).
        const postFlushResult = yield* dialerRuntime.sendMessage(
          "link-pace",
          "written after flush",
          "after-flush",
        );
        expect(postFlushResult.delivery).toBe("sent");
        yield* Deferred.await(postFlushDelivered);
        expect(hostDelivered[26]).toBe("after-flush");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect("a message written while the line comes back stays behind the ones that waited", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-order-" }),
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      const attach = (socket: ReturnType<typeof makeInMemoryWirePair>["a"]["socket"]) =>
        runtime.attachHostSocket({ linkId: "link-order", socket, initialState: "active" });
      const before = makeInMemoryWirePair();
      yield* attach(before.a.socket);
      yield* before.b.socket.close(1006, "gone");
      const back = makeInMemoryWirePair();
      const messages: Array<string> = [];
      const both = yield* Deferred.make<void>();
      back.b.socket.onMessage((data) => {
        const frame = JSON.parse(String(data)) as { readonly t: string; readonly text?: string };
        if (frame.t === "msg" && messages.push(frame.text!) === 2)
          Deferred.doneUnsafe(both, Effect.void);
      });
      yield* runtime.sendMessage("link-order", "first");
      yield* attach(back.a.socket);
      // The socket is there; the other computer has not said hello yet.
      expect((yield* runtime.sendMessage("link-order", "second")).delivery).toBe("queued");
      yield* back.b.socket.send(
        JSON.stringify({
          t: "hello",
          proto: "sshcode-link",
          versions: [1],
          caps: [],
          build: "test",
        }),
      );
      yield* Deferred.await(both);
      expect(messages).toEqual(["first", "second"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
    ),
  );

  it.effect("a host that was killed shows its links offline until the other computer is back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-killed-host-" });
      // What a killed host leaves: the link as it was while connected.
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "link-remote.json"),
        JSON.stringify({
          version: 1,
          links: {
            "link-killed": {
              linkId: "link-killed",
              role: "host",
              state: "active",
              createdAt: 0,
              lastSeenAt: 0,
              peerCaps: ["msg/1", "facts/1"],
              outbox: [],
              seenMessageIds: [],
              counters: {
                msgWindowTimestamps: [],
                msgDayTimestamps: [],
                fileMinTimestamps: [],
                fileDayTimestamps: [],
              },
            },
          },
        }),
        { mode: 0o600 },
      );
      yield* TestClock.adjust("1 hour");
      const runtime = yield* makeLinkRuntime({
        stateDir,
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      // Offline since it was last heard from, not since this start.
      expect((yield* runtime.getLink("link-killed"))?.offlineSince).toBe(0);
      expect((yield* runtime.sendMessage("link-killed", "hi", "m-1")).delivery).toBe("queued");
      // Everything the sender was told arrives stays; the one there is no room for says so.
      for (let index = 2; index <= LINK_LIMITS.outboxMessages; index++)
        yield* runtime.sendMessage("link-killed", "hi", `m-${index}`);
      expect(yield* Effect.flip(runtime.sendMessage("link-killed", "hi", "m-51"))).toMatchObject({
        reason: "outbox-full",
      });
      expect((yield* runtime.sendMessage("link-killed", "hi", "m-1")).delivery).toBe("queued");
      expect((yield* runtime.getLink("link-killed"))?.outbox.map(({ id }) => id)).toEqual(
        Array.from({ length: LINK_LIMITS.outboxMessages }, (_, index) => `m-${index + 1}`),
      );
      yield* runtime.attachHostSocket({
        linkId: "link-killed",
        socket: makeInMemoryWirePair().a.socket,
        initialState: "active",
      });
      expect((yield* runtime.getLink("link-killed"))?.offlineSince).toBeUndefined();
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
    ),
  );

  it.effect(
    "a disk that takes nothing for a moment fails the message, not the links; an unlink holds anyway",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-full-disk-" });
        const secrets = makeMemorySecretStore();
        const disk = { full: false };
        const pairs = {
          kept: makeInMemoryWirePair(),
          gone: makeInMemoryWirePair(),
        };
        const makeRuntime = makeLinkRuntime({
          stateDir,
          counterFlushIntervalMs: 60_000,
          transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
          messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
        }).pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, text, options) =>
              disk.full
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "WriteZero",
                      module: "FileSystem",
                      method: "writeFileString",
                      pathOrDescriptor: file,
                      description: "ENOSPC: no space left on device",
                    }),
                  )
                : fs.writeFileString(file, text, options),
          }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeRuntime;
            for (const linkId of ["kept", "gone"] as const)
              yield* runtime.attachHostSocket({
                linkId,
                socket: pairs[linkId].a.socket,
                initialState: "active",
              });

            disk.full = true;
            const refused = yield* runtime
              .sendMessage("kept", "not saved", "m-1")
              .pipe(Effect.flip);
            expect(refused._tag).toBe("LinkRemoteStoreError");
            yield* runtime.unlink("gone").pipe(Effect.ignore);
            expect((yield* runtime.getLink("gone"))?.state).toBe("ended");
            // Nothing half done: the refused message is not kept behind the sender's back.
            expect((yield* runtime.getLink("kept"))?.outbox).toEqual([]);
            expect(yield* runtime.isConnected("kept")).toBe(true);
            expect(yield* runtime.isConnected("gone")).toBe(false);

            disk.full = false;
            yield* runtime.sendMessage("kept", "saved", "m-2");
          }),
        );
        // The unlink reached the file once there was room.
        const again = yield* makeRuntime;
        expect((yield* again.getLink("gone"))?.state).toBe("ended");
        expect((yield* again.getLink("kept"))?.outbox.map(({ id }) => id)).toEqual(["m-2"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "an offline computer is asked again within a minute, and at once when a chat needs it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-redial-" });
        const dials: Array<number> = [];
        const offline = yield* Deferred.make<void>();
        const runtime = yield* makeLinkRuntime({
          stateDir,
          counterFlushIntervalMs: 0,
          transport: {
            redeemInvite: () => Effect.succeed({ accessToken: "redial-token", matchCode: "4321" }),
            openSocket: () =>
              Clock.currentTimeMillis.pipe(
                Effect.tap((now) => Effect.sync(() => dials.push(now))),
                Effect.andThen(
                  Effect.fail(new LinkDialError({ reason: "network", message: "Asleep" })),
                ),
              ),
          },
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkStateChanged: (_id, link) =>
              link.offlineSince === undefined
                ? Effect.void
                : Deferred.succeed(offline, undefined).pipe(Effect.asVoid),
          },
        }).pipe(
          Effect.provideService(
            ServerSecretStore.ServerSecretStore,
            makeMemorySecretStore().service,
          ),
        );
        yield* runtime.acceptInvite({
          linkId: "link-redial",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-redial`,
          localFacts: DIALER_FACTS,
        });
        const longestGap = () => Math.max(...dials.slice(1).map((at, index) => at - dials[index]!));

        yield* Deferred.await(offline);

        // The other laptop is closed for the evening.
        for (let step = 0; step < 6 * 60; step += 1) yield* TestClock.adjust("10 seconds");
        expect(longestGap()).toBeLessThanOrEqual(60_000);

        // A message, or a look into its folder, doesn't wait for the next minute.
        yield* TestClock.adjust("2 seconds");
        let before = dials.length;
        yield* runtime.sendMessage("link-redial", "Are you there?");
        yield* TestClock.adjust("1 second");
        expect(dials.length).toBe(before + 1);
        yield* TestClock.adjust("2 seconds");
        before = dials.length;
        yield* runtime.sendFileRequest("link-redial", { op: "list", args: {} });
        yield* TestClock.adjust("1 second");
        expect(dials.length).toBe(before + 1);

        // One that stays away is asked less often.
        yield* TestClock.adjust("2 days");
        dials.length = 0;
        for (let step = 0; step < 60; step += 1) yield* TestClock.adjust("1 minute");
        expect(dials.length).toBeLessThanOrEqual(60 / 3);
        expect(dials.length).toBeGreaterThanOrEqual(60 / 5 - 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );
});
