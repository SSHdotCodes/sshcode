import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LINK_LIMITS, type LinkFactsFrame } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  LinkDialError,
  makeLiveLinkDialerTransport,
  type LinkDialerTransport,
} from "./LinkDialerTransport.ts";
import { linkCredentialSecretName } from "./LinkRemoteStore.ts";
import { makeLinkRuntime, type LinkRuntimeOptions } from "./LinkRuntime.ts";
import {
  makeInMemoryWirePair,
  makeMemorySecretStore,
  TEST_HOST_NAME,
} from "./fakeLinkHost.test-utils.ts";
import { layerFixed as remoteLinksSwitch } from "./RemoteLinksSwitch.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, remoteLinksSwitch("on"));

const LOCAL_FACTS: LinkFactsFrame = { t: "facts", rev: 1, name: "Chat", working: false };

const makeDialer = Effect.fnUntraced(function* (input: {
  readonly openSocket: LinkDialerTransport["openSocket"];
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly waitBeforeReconnect?: LinkRuntimeOptions["waitBeforeReconnect"];
  readonly onOutboxDropped?: NonNullable<LinkRuntimeOptions["messageSeam"]["onOutboxDropped"]>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const runtime = yield* makeLinkRuntime({
    stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
    counterFlushIntervalMs: 0,
    transport: {
      redeemInvite: () => Effect.succeed({ accessToken: "token", matchCode: "4321" }),
      openSocket: input.openSocket,
    },
    messageSeam: {
      onMessage: () => Effect.succeed("delivered" as const),
      ...(input.onOutboxDropped ? { onOutboxDropped: input.onOutboxDropped } : {}),
    },
    ...(input.waitBeforeReconnect ? { waitBeforeReconnect: input.waitBeforeReconnect } : {}),
  }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, input.secrets));
  yield* runtime.acceptInvite({
    linkId: "link-1",
    inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-faults`,
    localFacts: LOCAL_FACTS,
  });
  return runtime;
});

describe("LinkRuntime when something goes wrong", () => {
  it.effect("a sign-in that can't be read for a moment does not end the link", () =>
    Effect.gen(function* () {
      const memory = makeMemorySecretStore();
      let unreadable = false;
      let dials = 0;
      const runtime = yield* makeDialer({
        openSocket: () =>
          Effect.suspend(() => {
            dials += 1;
            return Effect.fail(new LinkDialError({ reason: "network", message: "Asleep" }));
          }),
        secrets: {
          ...memory.service,
          get: (name, options) =>
            Effect.suspend(() =>
              unreadable
                ? Effect.fail(
                    new ServerSecretStore.SecretStoreReadError({
                      resource: name,
                      cause: new Error("EMFILE: too many open files"),
                    }),
                  )
                : memory.service.get(name, options),
            ),
        },
      });
      for (let step = 0; step < 30; step++) yield* TestClock.adjust("1 second");
      unreadable = true;
      for (let step = 0; step < 120; step++) yield* TestClock.adjust("1 second");
      expect((yield* runtime.getLink("link-1"))?.state).toBe("pending");
      expect(memory.has(linkCredentialSecretName("link-1"))).toBe(true);
      // Once it can be read, the link goes on by itself.
      unreadable = false;
      const before = dials;
      for (let step = 0; step < 120; step++) yield* TestClock.adjust("1 second");
      expect(dials).toBeGreaterThan(before);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a retry after interruption during a save takes one outbox slot after restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" });
      let interruptSave = false;
      const open = makeLinkRuntime({
        stateDir,
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            fs.rename(from, to).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (interruptSave) Fiber.getCurrent()?.interruptUnsafe();
                }),
              ),
            ),
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* open;
          yield* runtime.notifyHostApproved("link-1");
          const send = runtime.sendMessage("link-1", "hello", "m-1");
          interruptSave = true;
          const first = yield* send.pipe(Effect.forkChild);
          expect((yield* Fiber.await(first))._tag).toBe("Failure");
          interruptSave = false;
          expect((yield* send).delivery).toBe("queued");
        }),
      );
      const again = yield* open;
      expect((yield* again.getLink("link-1"))?.outbox.map(({ id }) => id)).toEqual(["m-1"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("expiring old messages on reconnect keeps one being saved at that moment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const welcome = yield* Deferred.make<void>();
      const writing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const flushed = yield* Deferred.make<void>();
      let holdWrite = false;
      const dropped: number[] = [];
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
        counterFlushIntervalMs: 0,
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: {
          onMessage: () => Effect.succeed("delivered" as const),
          onFacts: () => Deferred.succeed(flushed, undefined).pipe(Effect.asVoid),
          onOutboxDropped: (_, count) => Effect.sync(() => void dropped.push(count)),
        },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (holdWrite) {
                holdWrite = false;
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(resume);
              }
              yield* fs.rename(from, to);
            }),
        }),
      );
      yield* runtime.notifyHostApproved("link-1");
      yield* runtime.sendMessage("link-1", "old", "old");
      yield* TestClock.adjust("8 days");
      const pair = makeInMemoryWirePair();
      yield* runtime.attachHostSocket({
        linkId: "link-1",
        initialState: "active",
        socket: {
          ...pair.a.socket,
          // The flush starts while the new message holds the store lock.
          send: (text) =>
            pair.a.socket
              .send(text)
              .pipe(
                Effect.andThen(() =>
                  Deferred.succeed(welcome, undefined).pipe(
                    Effect.andThen(Deferred.await(writing)),
                  ),
                ),
              ),
        },
      });
      yield* pair.b.socket.send(
        JSON.stringify({
          t: "hello",
          proto: "sshcode-link",
          versions: [1],
          caps: [],
          build: "test",
        }),
      );
      yield* Deferred.await(welcome);
      holdWrite = true;
      const send = yield* runtime.sendMessage("link-1", "new", "new").pipe(Effect.forkChild);
      yield* Deferred.await(writing);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(send);
      yield* pair.b.socket.send(JSON.stringify(LOCAL_FACTS));
      yield* Deferred.await(flushed);
      expect((yield* runtime.getLink("link-1"))?.outbox.map(({ id }) => id)).toEqual(["new"]);
      expect(dropped).toEqual([1]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("two messages sent at once can't push out one that already waits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      const pair = makeInMemoryWirePair();
      yield* runtime.attachHostSocket({
        linkId: "link-1",
        socket: pair.a.socket,
        initialState: "active",
      });
      yield* pair.b.socket.close(1006, "gone");
      for (let index = 1; index < LINK_LIMITS.outboxMessages; index++)
        yield* runtime.sendMessage("link-1", "hi", `m-${index}`);
      const results = yield* Effect.all(
        ["late-a", "late-b"].map((id) =>
          Effect.exit(runtime.sendMessage("link-1", "hi", id)).pipe(
            Effect.map((exit) => exit._tag),
          ),
        ),
        { concurrency: "unbounded" },
      );
      expect(results.toSorted()).toEqual(["Failure", "Success"]);
      const waiting = (yield* runtime.getLink("link-1"))?.outbox.map(({ id }) => id) ?? [];
      expect(waiting).toHaveLength(LINK_LIMITS.outboxMessages);
      expect(waiting[0]).toBe("m-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a link that can't be saved leaves no sign-in behind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" });
      const memory = makeMemorySecretStore();
      const runtime = yield* makeLinkRuntime({
        stateDir,
        transport: {
          // In the way of the file, so saving it fails.
          redeemInvite: () =>
            fs
              .makeDirectory(`${stateDir}/link-remote.json/in-the-way`, { recursive: true })
              .pipe(Effect.orDie, Effect.as({ accessToken: "token", matchCode: "4321" })),
          openSocket: () => Effect.die("never dialed"),
        },
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, memory.service));
      const failed = yield* Effect.flip(
        runtime.acceptInvite({
          linkId: "link-1",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-faults`,
          localFacts: LOCAL_FACTS,
        }),
      );
      expect(failed._tag).toBe("LinkRemoteStoreError");
      expect(memory.has(linkCredentialSecretName("link-1"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a message written while its link is ended is not called queued", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      yield* runtime.attachHostSocket({
        linkId: "link-1",
        socket: makeInMemoryWirePair().a.socket,
        initialState: "active",
      });
      const [, sent] = yield* Effect.all(
        [runtime.unlink("link-1"), Effect.flip(runtime.sendMessage("link-1", "too late", "m-1"))],
        { concurrency: "unbounded" },
      );
      expect(sent).toMatchObject({ reason: "link-ended" });
      expect(yield* runtime.getLink("link-1")).toMatchObject({ state: "ended", outbox: [] });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a link that ends tells of the messages that never went out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const told: unknown[] = [];
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: {
          onMessage: () => Effect.succeed("delivered" as const),
          onOutboxDropped: (_, count, reason) => Effect.sync(() => void told.push([count, reason])),
          onLinkEnded: (_, reason) => Effect.sync(() => void told.push(reason)),
        },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      yield* runtime.notifyHostApproved("link-1");
      expect((yield* runtime.sendMessage("link-1", "hello", "m-1")).delivery).toBe("queued");
      yield* runtime.unlink("link-1");
      expect(told).toEqual([[1, "ended"], "local-unlinked"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ending an offline dialer's link reports its discarded queue once", () =>
    Effect.gen(function* () {
      const dropped: number[] = [];
      const runtime = yield* makeDialer({
        openSocket: () => Effect.fail(new LinkDialError({ reason: "network", message: "Asleep" })),
        secrets: makeMemorySecretStore().service,
        onOutboxDropped: (_, count) => Effect.sync(() => void dropped.push(count)),
      });
      yield* runtime.notifyHostApproved("link-1");
      yield* runtime.sendMessage("link-1", "hello", "m-1");
      yield* runtime.unlink("link-1");
      expect(dropped).toEqual([1]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a delivery confirmed while unlinking is not reported as dropped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pair = makeInMemoryWirePair();
      const flushed = yield* Deferred.make<void>();
      const ack = yield* Deferred.make<void>();
      const dropped: number[] = [];
      const runtime = yield* makeLinkRuntime({
        stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
        transport: makeLiveLinkDialerTransport({ addressChecker: async () => undefined }),
        messageSeam: {
          onMessage: () => Effect.succeed("delivered" as const),
          onFacts: () => Deferred.succeed(flushed, undefined).pipe(Effect.asVoid),
          onMessageAck: () => Deferred.succeed(ack, undefined).pipe(Effect.asVoid),
          onOutboxDropped: (_, count) => Effect.sync(() => void dropped.push(count)),
        },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, makeMemorySecretStore().service),
      );
      yield* runtime.notifyHostApproved("link-1");
      yield* runtime.sendMessage("link-1", "hello", "m-1");
      yield* runtime.attachHostSocket({
        linkId: "link-1",
        initialState: "active",
        socket: pair.a.socket,
        onEnded: () =>
          pair.b.socket
            .send(JSON.stringify({ t: "ack", id: "m-1", status: "delivered" }))
            .pipe(Effect.orDie, Effect.andThen(Deferred.await(ack))),
      });
      yield* pair.b.socket.send(
        JSON.stringify({
          t: "hello",
          proto: "sshcode-link",
          versions: [1],
          caps: [],
          build: "test",
        }),
      );
      yield* pair.b.socket.send(JSON.stringify(LOCAL_FACTS));
      yield* Deferred.await(flushed);
      yield* runtime.unlink("link-1");
      expect(dropped).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a computer that hangs up on every connection is asked ever more rarely", () =>
    Effect.gen(function* () {
      const waits: Array<number> = [];
      const enough = yield* Deferred.make<void>();
      yield* makeDialer({
        // What a host does whose saved links are damaged: it takes the connection and drops it.
        openSocket: () =>
          Effect.sync(() => {
            const pair = makeInMemoryWirePair();
            pair.b.socket.onMessage(() => pair.a.deliverClose(1006, "dropped"));
            return pair.a.socket;
          }),
        secrets: makeMemorySecretStore().service,
        waitBeforeReconnect: (_linkId, _attempt, delayMs) =>
          Effect.suspend(() =>
            waits.push(delayMs) < 8
              ? Effect.void
              : Deferred.succeed(enough, undefined).pipe(Effect.andThen(Effect.never)),
          ),
      });
      yield* Deferred.await(enough);
      expect(waits.at(-1)).toBeGreaterThan(30_000);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
