// @effect-diagnostics nodeBuiltinImport:off - tests exercise real filesystem tamper checks and local link sockets.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LINK_LIMITS, type LinkFactsFrame } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeLiveLinkDialerTransport } from "./LinkDialerTransport.ts";
import { makeLinkRuntime, type LinkRequireGate, type LinkRequireState } from "./LinkRuntime.ts";
import { layerFixed as remoteLinksSwitch } from "./RemoteLinksSwitch.ts";
import {
  makeControllableRequireGate,
  makeFakeLinkHost,
  makeInMemoryWirePair,
  makeLoopbackAddressChecker,
  makeMemorySecretStore,
  TEST_HOST_CERT,
  TEST_HOST_NAME,
} from "./fakeLinkHost.test-utils.ts";

// These tests build the link runtime on its own; a missing switch is off, so turn links on.
const linksOn = remoteLinksSwitch("on");

const HOST_FACTS: LinkFactsFrame = {
  t: "facts",
  rev: 1,
  name: "Host chat",
  working: false,
};

const DIALER_FACTS: LinkFactsFrame = {
  t: "facts",
  rev: 1,
  name: "Dialer chat",
  working: false,
};

const unusedTransport = makeLiveLinkDialerTransport({
  addressChecker: async () => undefined,
});

describe("L4 independent security & correctness review (failing reproducers)", () => {
  it.live(
    "CRITICAL: pending dialer cannot self-approve a host link by sending approved or welcome frames",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-bypass-" });
        const secrets = makeMemorySecretStore();
        const delivered: Array<string> = [];
        const fileOps: Array<string> = [];

        const hostRuntime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          messageSeam: {
            onMessage: (_linkId, frame) =>
              Effect.sync(() => {
                delivered.push(frame.id);
                return "delivered" as const;
              }),
          },
          fileSeam: {
            onFileRequest: (_linkId, frame) =>
              Effect.sync(() => {
                fileOps.push(frame.id);
                return { ok: true as const, result: { entries: [], truncated: false } };
              }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        // Case 1: Unapproved dialer sends `{ t: "approved" }` to a pending host.
        const pair1 = makeInMemoryWirePair();
        const responses1 = yield* Queue.unbounded<Record<string, unknown>>();
        pair1.b.socket.onMessage((data) => {
          if (typeof data === "string") {
            Queue.offerUnsafe(responses1, JSON.parse(data) as Record<string, unknown>);
          }
        });

        yield* hostRuntime.attachHostSocket({
          linkId: "link-bypass-approved",
          socket: pair1.a.socket,
          initialState: "pending",
          matchCode: "4821",
          localFacts: HOST_FACTS,
        });

        yield* pair1.b.socket.send(JSON.stringify({ t: "approved" }));
        yield* pair1.b.socket.send(
          JSON.stringify({
            t: "msg",
            id: "unapproved-msg-1",
            text: "Injected without owner approval",
            sentAt: "2026-11-29T20:00:00.000Z",
          }),
        );
        yield* pair1.b.socket.send(
          JSON.stringify({
            t: "file",
            id: "unapproved-file-1",
            op: "list",
            args: {},
          }),
        );

        const msgReply = yield* Queue.take(responses1);
        const fileReply = yield* Queue.take(responses1);
        const stored1 = yield* hostRuntime.getLink("link-bypass-approved");

        expect(stored1?.state).toBe("pending");
        expect(delivered).toEqual([]);
        expect(fileOps).toEqual([]);
        expect(msgReply).toEqual({ t: "refused", id: "unapproved-msg-1", reason: "policy" });
        expect(fileReply).toEqual({
          t: "file-res",
          id: "unapproved-file-1",
          ok: false,
          error: "policy",
        });

        // Case 2: Unapproved dialer sends `{ t: "welcome", status: "active" }` to a pending host.
        const pair2 = makeInMemoryWirePair();
        const responses2 = yield* Queue.unbounded<Record<string, unknown>>();
        pair2.b.socket.onMessage((data) => {
          if (typeof data === "string") {
            Queue.offerUnsafe(responses2, JSON.parse(data) as Record<string, unknown>);
          }
        });

        yield* hostRuntime.attachHostSocket({
          linkId: "link-bypass-welcome",
          socket: pair2.a.socket,
          initialState: "pending",
          matchCode: "9999",
          localFacts: HOST_FACTS,
        });

        yield* pair2.b.socket.send(
          JSON.stringify({
            t: "welcome",
            v: 1,
            caps: ["msg/1", "facts/1", "files.read/1"],
            status: "active",
          }),
        );
        yield* pair2.b.socket.send(
          JSON.stringify({
            t: "msg",
            id: "unapproved-msg-2",
            text: "Injected via forged welcome",
            sentAt: "2026-11-29T20:00:00.000Z",
          }),
        );

        const msgReply2 = yield* Queue.take(responses2);
        const stored2 = yield* hostRuntime.getLink("link-bypass-welcome");
        expect(stored2?.state).toBe("pending");
        expect(delivered).toEqual([]);
        expect(msgReply2).toEqual({ t: "refused", id: "unapproved-msg-2", reason: "policy" });
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "HIGH: L4 LinkRuntime enforces message rate limit (30 / 10 min) even after recordSeenMessage mutates the link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-msgrate-" });
        const secrets = makeMemorySecretStore();
        let deliveredCount = 0;

        const hostRuntime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          counterFlushIntervalMs: 0,
          messageSeam: {
            onMessage: () =>
              Effect.sync(() => {
                deliveredCount += 1;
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

        yield* hostRuntime.attachHostSocket({
          linkId: "link-msg-rate",
          socket: pair.a.socket,
          initialState: "active",
          localFacts: HOST_FACTS,
        });

        const totalToSend = LINK_LIMITS.messagesPerWindow + 5;
        let refusedRateCount = 0;
        for (let i = 0; i < totalToSend; i++) {
          // Stay well below the 20 frames/s socket limit by advancing 1.5 s every 10 frames.
          if (i > 0 && i % 10 === 0) {
            yield* TestClock.adjust("1500 millis");
          }
          yield* pair.b.socket.send(
            JSON.stringify({
              t: "msg",
              id: `msg-rate-${i}`,
              text: `Message ${i}`,
              sentAt: "2026-11-29T20:00:00.000Z",
            }),
          );
          const reply = yield* Queue.take(replies);
          if (reply.t === "refused" && reply.reason === "rate") {
            refusedRateCount += 1;
          }
        }

        expect(deliveredCount).toBe(LINK_LIMITS.messagesPerWindow);
        expect(refusedRateCount).toBe(5);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.effect(
    "HIGH: L4 LinkRuntime preserves file-op rate counters when setInbox or sendMessage mutates the link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-filerate-" });
        const secrets = makeMemorySecretStore();
        let executedOps = 0;

        const hostRuntime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          counterFlushIntervalMs: 0,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
          },
          fileSeam: {
            onFileRequest: () =>
              Effect.sync(() => {
                executedOps += 1;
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

        yield* hostRuntime.attachHostSocket({
          linkId: "link-file-rate",
          socket: pair.a.socket,
          initialState: "active",
          localFacts: HOST_FACTS,
        });

        // After each file op, a local store mutation (`setInbox`) runs before the next incoming frame's
        // `onActivity` copies `linksCache.counters` into `store`, wiping the just-recorded file op timestamp.
        const totalOps = LINK_LIMITS.fileOpsPerMinute + 10;
        let rateLimited = 0;
        for (let i = 0; i < totalOps; i++) {
          if (i > 0 && i % 15 === 0) {
            yield* TestClock.adjust("1500 millis");
          }
          yield* pair.b.socket.send(
            JSON.stringify({
              t: "file",
              id: `file-op-${i}`,
              op: "list",
              args: {},
            }),
          );
          const reply = yield* Queue.take(replies);
          if (reply.ok === false && reply.error === "rate_limited") {
            rateLimited += 1;
          }
          yield* hostRuntime.setInbox("link-file-rate", { held: [], nextMessage: i, factsRev: 1 });
        }

        expect(executedOps).toBe(LINK_LIMITS.fileOpsPerMinute);
        expect(rateLimited).toBe(10);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "MEDIUM: pending device cannot overwrite L4 stored peerFacts by reconnecting on a second socket",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-pendfacts-" });
        const secrets = makeMemorySecretStore();
        const seenFacts: Array<string> = [];

        const hostRuntime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onFacts: (_linkId, facts) =>
              Effect.sync(() => {
                seenFacts.push(facts.name);
              }),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        // Socket 1: pending device sends initial facts.
        const pair1 = makeInMemoryWirePair();
        const pong1 = yield* Deferred.make<void>();
        pair1.b.socket.onMessage((data) => {
          if (typeof data === "string" && JSON.parse(data).t === "pong") {
            Deferred.doneUnsafe(pong1, Exit.succeed(undefined));
          }
        });
        yield* hostRuntime.attachHostSocket({
          linkId: "link-pending-facts-reconn",
          socket: pair1.a.socket,
          initialState: "pending",
          matchCode: "4821",
        });
        yield* pair1.b.socket.send(
          JSON.stringify({ t: "facts", rev: 1, name: "Original Peer", working: false }),
        );
        yield* pair1.b.socket.send(JSON.stringify({ t: "ping", n: 1 }));
        yield* Deferred.await(pong1);

        // Socket 2: same pending device reconnects and tries to overwrite its offered facts.
        const pair2 = makeInMemoryWirePair();
        const pong2 = yield* Deferred.make<void>();
        pair2.b.socket.onMessage((data) => {
          if (typeof data === "string" && JSON.parse(data).t === "pong") {
            Deferred.doneUnsafe(pong2, Exit.succeed(undefined));
          }
        });
        yield* hostRuntime.attachHostSocket({
          linkId: "link-pending-facts-reconn",
          socket: pair2.a.socket,
          initialState: "pending",
          matchCode: "4821",
        });
        yield* pair2.b.socket.send(
          JSON.stringify({ t: "facts", rev: 2, name: "Spoofed Trusted Peer", working: false }),
        );
        yield* pair2.b.socket.send(JSON.stringify({ t: "ping", n: 2 }));
        yield* Deferred.await(pong2);

        const stored = yield* hostRuntime.getLink("link-pending-facts-reconn");
        expect(seenFacts).toEqual(["Original Peer"]);
        expect(stored?.peerFacts?.name).toBe("Original Peer");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "MEDIUM: L4 require gate blocks attachHostSocket and sendFacts when requireState is on",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-reqgate-" });
        const secrets = makeMemorySecretStore();
        const requireRef = yield* Ref.make<LinkRequireState>("off");
        // Gate with silent change stream to prove synchronous requireState checks on direct entry points.
        const silentGate: LinkRequireGate = {
          requireState: Ref.get(requireRef),
          changes: Stream.empty,
        };

        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport: unusedTransport,
          requireGate: silentGate,
          messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        const pair = makeInMemoryWirePair();
        const sentToPeer: Array<Record<string, unknown>> = [];
        pair.b.socket.onMessage((data) => {
          if (typeof data === "string") {
            sentToPeer.push(JSON.parse(data) as Record<string, unknown>);
          }
        });

        yield* runtime.attachHostSocket({
          linkId: "link-req-facts",
          socket: pair.a.socket,
          initialState: "active",
        });

        // Flip requireState to "on" (simulating race before async change stream runs).
        yield* Ref.set(requireRef, "on");
        const factsExit = yield* Effect.exit(
          runtime.sendFacts("link-req-facts", {
            t: "facts",
            rev: 2,
            name: "Secret",
            working: false,
          }),
        );
        // Drain microtask delivery from InMemoryWirePair.
        yield* Effect.yieldNow;

        expect(Exit.isFailure(factsExit)).toBe(true);
        expect(sentToPeer.some((frame) => frame.t === "facts")).toBe(false);

        // attachHostSocket under require="on" must refuse / close the socket instead of accepting traffic.
        const pair2 = makeInMemoryWirePair();
        yield* runtime
          .attachHostSocket({
            linkId: "link-req-attach",
            socket: pair2.a.socket,
            initialState: "active",
          })
          .pipe(Effect.ignore);
        expect(yield* runtime.isConnected("link-req-attach")).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "MEDIUM: tamper lock-down triggered from an active dialer fiber still closes other open sockets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-rev-tamper-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "secret-tamper",
          validToken: "token-tamper",
          autoWelcome: { status: "active" },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });

        const dialerActive = yield* Deferred.make<void>();
        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          requireGate: (yield* makeControllableRequireGate("off")).gate,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered" as const),
            onLinkStateChanged: (linkId, snap) =>
              linkId === "dialer-link" && snap.state === "active"
                ? Deferred.succeed(dialerActive, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        // Open a dialer link AND a second host link on the same runtime.
        yield* runtime.acceptInvite({
          linkId: "dialer-link",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=secret-tamper`,
          localFacts: DIALER_FACTS,
        });
        const dialerConn = yield* host.takeConnection;
        yield* Deferred.await(dialerActive);

        const hostPair = makeInMemoryWirePair();
        yield* runtime.attachHostSocket({
          linkId: "host-link",
          socket: hostPair.a.socket,
          initialState: "active",
        });
        expect(yield* runtime.isConnected("host-link")).toBe(true);

        // Tamper link-remote.json externally, then trigger a store write FROM the dialer's own session fiber.
        const storeFile = NodePath.join(stateDir, "link-remote.json");
        NodeFS.writeFileSync(storeFile, '{"version":1,"links":{}}', { mode: 0o600 });
        dialerConn.sendFrame({
          t: "facts",
          rev: 2,
          name: "Trigger tamper on dialer fiber",
          working: false,
        });

        // Dialer connection closes because its fiber was interrupted by tamper lock-down.
        yield* dialerConn.waitForClose();
        // Other open sockets on the same runtime MUST also be closed by registry.closeAll!
        expect(yield* runtime.isConnected("host-link")).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );
});
