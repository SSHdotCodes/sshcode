import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LINK_LIMITS, type LinkFactsFrame } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
}) {
  const fs = yield* FileSystem.FileSystem;
  const runtime = yield* makeLinkRuntime({
    stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "link-faults-" }),
    counterFlushIntervalMs: 0,
    transport: {
      redeemInvite: () => Effect.succeed({ accessToken: "token", matchCode: "4321" }),
      openSocket: input.openSocket,
    },
    messageSeam: { onMessage: () => Effect.succeed("delivered" as const) },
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
