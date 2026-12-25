import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes, EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as E2eRequire from "../e2e/E2eRequire.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode, signPayload } from "./utils.ts";

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

const makeDiskSessionStoreLayer = Effect.fn("makeDiskSessionStoreLayer")(function* (
  baseDir: string,
  token?: string,
) {
  const devUrl = new URL("http://127.0.0.1:5173");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const layerPersistence = SqlitePersistence.layerFromPath(paths.dbPath);
  return SessionStore.layer.pipe(
    Layer.provide(layerPersistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(EnvironmentId.make(baseDir))),
    Layer.provide(
      layerServerConfig({
        ...paths,
        baseDir,
        mode: "web",
        devUrl,
        ...(token === undefined ? {} : { devAuthToken: Redacted.make(token) }),
      }),
    ),
  );
});

const repositoryFailure = new PersistenceSqlError({
  operation: "AuthSessionRepository.getById:query",
  detail: "sqlite is unavailable",
});

const layerFailingSessionLookupRepository = Layer.succeed(AuthSessions.AuthSessionRepository, {
  create: () => Effect.void,
  createReplacingActive: () => Effect.succeed([]),
  createIfAbsent: () => Effect.void,
  getById: () => Effect.fail(repositoryFailure),
  listActive: () => Effect.succeed([]),
  revoke: () => Effect.fail(repositoryFailure),
  revokeAllExcept: () => Effect.fail(repositoryFailure),
  setLastConnectedAt: () => Effect.void,
  setClientConnection: () => Effect.void,
});

const layerFailingSessionLookupCredential = Layer.effect(
  SessionStore.SessionStore,
  SessionStore.make,
).pipe(
  Layer.provide(layerFailingSessionLookupRepository),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
  Layer.provide(layerServerConfig()),
);

it.layer(NodeServices.layer)("SessionStore.layer", (it) => {
  it.effect("a sandbox's sign-in lasts a day, so its cookies do not pile up", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const { expiresAt } = yield* sessions.issue();
      expect(expiresAt.epochMilliseconds - (yield* DateTime.now).epochMilliseconds).toBe(
        Duration.toMillis(Duration.days(1)),
      );
    }).pipe(
      Effect.provide(layerSessionStore()),
      Effect.provideService(HostProcess.Environment, { T3CODE_QA_SANDBOX: "1" }),
    ),
  );

  it.effect.each(["revoke", "revokeAllExcept", "replace"] as const)(
    "invalidates every connection for a session on %s and leaves other sessions active",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "owner" });
        const client = yield* sessions.issue(relaySessionInput);
        const ownerInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(owner.sessionId)
          .pipe(
            Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const first = yield* sessions
          .awaitInvalidation(client.sessionId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* sessions
          .awaitInvalidation(client.sessionId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (operation === "revoke") yield* sessions.revoke(client.sessionId);
        else if (operation === "revokeAllExcept") yield* sessions.revokeAllExcept(owner.sessionId);
        else yield* sessions.issue({ ...relaySessionInput, replaceSessionId: client.sessionId });
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.isDone(ownerInvalidated)).toBe(false);
        // A connection whose upgrade authenticated just before revocation must also stop.
        yield* sessions.awaitInvalidation(client.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("ends an open connection whose session another process revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const rows = yield* AuthSessions.AuthSessionRepository;
      const client = yield* sessions.issue({ subject: "laptop", method: "bearer-access-token" });
      const other = yield* sessions.issue({ subject: "tablet", method: "bearer-access-token" });
      const watch = (session: typeof client) =>
        sessions
          .awaitInvalidation(session.sessionId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
      const revokedSocket = yield* watch(client);
      const otherSocket = yield* watch(other);
      yield* TestClock.adjust(Duration.minutes(5));
      expect(revokedSocket.pollUnsafe()).toBeUndefined();
      // `auth session revoke` writes the database; this server's own store hears nothing.
      yield* rows.revoke({ sessionId: client.sessionId, revokedAt: yield* DateTime.now });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.yieldNow;
      expect(revokedSocket.pollUnsafe()?._tag).toBe("Success");
      expect(otherSocket.pollUnsafe()).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps an open connection when a routine check finds the database busy", () => {
    let busy = false;
    const layerBusyRepository = Layer.effect(
      AuthSessions.AuthSessionRepository,
      Effect.map(AuthSessions.make, (rows) => ({
        ...rows,
        getById: (input) => (busy ? Effect.fail(repositoryFailure) : rows.getById(input)),
      })),
    );
    return Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const socket = yield* sessions
        .awaitInvalidation(client.sessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      busy = true;
      yield* TestClock.adjust(Duration.minutes(5));
      expect(socket.pollUnsafe()).toBeUndefined();
      busy = false;
      yield* sessions.revoke(client.sessionId);
      yield* Fiber.join(socket);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          Layer.effect(SessionStore.SessionStore, SessionStore.make).pipe(
            Layer.provide(layerBusyRepository),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
            Layer.provide(layerServerConfig()),
          ),
          TestClock.layer(),
        ),
      ),
    );
  });

  it.effect(
    "does not extend a revoked session onto its renewal when the expiry check cannot read the database",
    () => {
      let failId: string | undefined;
      const layerFlakyRepository = Layer.effect(
        AuthSessions.AuthSessionRepository,
        Effect.map(AuthSessions.make, (rows) => ({
          ...rows,
          getById: (input) =>
            input.sessionId === failId ? Effect.fail(repositoryFailure) : rows.getById(input),
        })),
      );
      return Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const rows = yield* AuthSessions.AuthSessionRepository;
        const original = yield* sessions.issue(relaySessionInput);
        const socket = yield* sessions
          .awaitInvalidation(original.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust(Duration.minutes(59));
        yield* sessions.issue({ ...relaySessionInput, ttl: Duration.hours(2) });
        // Another process revokes the original session just before it expires.
        yield* rows.revoke({ sessionId: original.sessionId, revokedAt: yield* DateTime.now });
        failId = original.sessionId;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Effect.yieldNow;
        expect(socket.pollUnsafe()).toBeDefined();
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            Layer.effect(SessionStore.SessionStore, SessionStore.make).pipe(
              Layer.provideMerge(layerFlakyRepository),
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
              Layer.provide(layerServerConfig()),
            ),
            TestClock.layer(),
          ),
        ),
      );
    },
  );

  it.effect("expires a connected session at its credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(watcher);
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "same grant", renewal: {}, closesAtMinute: 119 },
    { name: "another key", renewal: { proofKeyThumbprint: "other-key" }, closesAtMinute: 60 },
    { name: "another subject", renewal: { subject: "other-subject" }, closesAtMinute: 60 },
    {
      name: "fewer scopes",
      renewal: { scopes: ["orchestration:read"] as const },
      closesAtMinute: 60,
    },
    {
      name: "broader scopes",
      renewal: { scopes: [...AuthStandardClientScopes, "access:write"] as const },
      closesAtMinute: 60,
    },
  ])("only follows a timely renewal with the same grant: $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      yield* TestClock.adjust(Duration.millis((testCase.closesAtMinute - 59) * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(1);
      yield* Fiber.join(watcher);
      expect((yield* Effect.flip(sessions.verify(client.token)))._tag).toBe(
        "SessionTokenExpiredError",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "same grant", renewal: {}, active: true },
    { name: "another key", renewal: { proofKeyThumbprint: "other-key" }, active: false },
    { name: "another subject", renewal: { subject: "other-subject" }, active: false },
    { name: "fewer scopes", renewal: { scopes: ["orchestration:read"] as const }, active: false },
    {
      name: "broader scopes",
      renewal: { scopes: [...AuthStandardClientScopes, "access:write"] as const },
      active: false,
    },
  ])("a socket's first login counts as active through its renewal: $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const key = relaySessionInput.proofKeyThumbprint;
      yield* TestClock.adjust(Duration.minutes(59));
      const renewed = yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      expect(yield* sessions.isSessionActive(client.sessionId, key)).toBe(true);
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* sessions.isSessionActive(client.sessionId, key)).toBe(testCase.active);
      expect(yield* sessions.isSessionActive(client.sessionId)).toBe(false);
      yield* sessions.revoke(renewed.sessionId);
      expect(yield* sessions.isSessionActive(client.sessionId, key)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect(
    "isSessionActive rejects broken renewal chains, gaps after expiry, and mismatched keys",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const key = relaySessionInput.proofKeyThumbprint;
        const otherKey = "other-phone-key";

        // 1. Intermediate revocation in a multi-hop chain (original -> earlier -> latest).
        const original = yield* sessions.issue(relaySessionInput);
        yield* TestClock.adjust(Duration.minutes(59));
        const earlier = yield* sessions.issue(relaySessionInput);
        yield* TestClock.adjust(Duration.minutes(59));
        yield* sessions.issue(relaySessionInput);
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* sessions.isSessionActive(original.sessionId, key)).toBe(true);
        yield* sessions.revoke(earlier.sessionId);
        expect(yield* sessions.isSessionActive(original.sessionId, key)).toBe(false);

        // 2. Gap after expiry: expired session must not be resurrected by a later login.
        const gapped = yield* sessions.issue({ ...relaySessionInput, proofKeyThumbprint: "gap-k" });
        yield* TestClock.adjust(Duration.minutes(65));
        yield* sessions.issue({ ...relaySessionInput, proofKeyThumbprint: "gap-k" });
        expect(yield* sessions.isSessionActive(gapped.sessionId, "gap-k")).toBe(false);

        // 3. Mismatched key: an expired session of key A must not ride on key B's active login.
        const ofKeyA = yield* sessions.issue({ ...relaySessionInput, proofKeyThumbprint: "key-a" });
        yield* TestClock.adjust(Duration.minutes(59));
        yield* sessions.issue({ ...relaySessionInput, proofKeyThumbprint: otherKey });
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* sessions.isSessionActive(ofKeyA.sessionId, otherKey)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each(["original", "earlier", "latest"] as const)(
    "closes a renewed socket when its %s credential is revoked",
    (revoked) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const original = yield* sessions.issue(relaySessionInput);
        const invalidated = yield* Deferred.make<void>();
        const watcher = yield* sessions
          .awaitInvalidation(original.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(
            Effect.andThen(Deferred.succeed(invalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* TestClock.adjust(Duration.minutes(59));
        const earlier = yield* sessions.issue(relaySessionInput);
        yield* TestClock.adjust(Duration.minutes(59));
        const latest = yield* sessions.issue(relaySessionInput);
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Deferred.isDone(invalidated)).toBe(false);
        yield* sessions.revoke({ original, earlier, latest }[revoked].sessionId);
        yield* Fiber.join(watcher);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("ignores an expired session losing another socket after renewal", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* sessions.markDisconnected(client.sessionId);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* Fiber.interrupt(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keys remote cookies by environment identity instead of state directory", () =>
    Effect.gen(function* () {
      const cookieName = (stateDir: string, environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          return sessions.cookieName;
        }).pipe(
          Effect.provide(
            layerSessionStore({ mode: "web", host: "192.168.1.50", stateDir }, environmentId),
          ),
        );

      const original = yield* cookieName("/srv/t3-one", EnvironmentId.make("environment-one"));
      const moved = yield* cookieName("/srv/t3-moved", EnvironmentId.make("environment-one"));
      const other = yield* cookieName("/srv/t3-one", EnvironmentId.make("environment-two"));

      expect(moved).toBe(original);
      expect(other).not.toBe(original);
    }),
  );

  it.effect("keeps reusable dev auth local across disk-backed stores and restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const baseA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-a-" });
      const baseB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-b-" });
      const layerA = yield* makeDiskSessionStoreLayer(baseA, token);
      const fromA = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        const local = yield* sessions.issue({ subject: "environment-a" });
        const ticket = yield* sessions.issueWebSocketToken(local.sessionId);
        yield* sessions.revoke(dev.sessionId);
        return { dev, local, ticket };
      }).pipe(Effect.provide(layerA), Effect.scoped);

      const layerB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        expect((yield* Effect.flip(sessions.verify(fromA.local.token)))._tag).toBe(
          "InvalidSessionTokenSignatureError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(fromA.ticket.token)))._tag).toBe(
          "InvalidWebSocketTokenSignatureError",
        );
      }).pipe(Effect.provide(layerB), Effect.scoped);

      const layerReopenedB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        expect((yield* sessions.verifyWebSocketToken(ticket.token)).sessionId).toBe(dev.sessionId);
      }).pipe(Effect.provide(layerReopenedB), Effect.scoped);

      const layerReopenedA = yield* makeDiskSessionStoreLayer(baseA, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      }).pipe(Effect.provide(layerReopenedA), Effect.scoped);
    }),
  );

  it.effect("invalidates old dev credentials and tickets after rotation or removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-rotation-" });
      const oldToken = "old-reusable-dev-auth-token-that-is-long-enough";
      const newToken = "new-reusable-dev-auth-token-that-is-long-enough";
      const layerInitial = yield* makeDiskSessionStoreLayer(baseDir, oldToken);
      const old = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(oldToken);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        return { dev, ticket };
      }).pipe(Effect.provide(layerInitial), Effect.scoped);

      const layerRotated = yield* makeDiskSessionStoreLayer(baseDir, newToken);
      const rotated = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(oldToken)))._tag).toBe(
          "MalformedSessionTokenError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(old.ticket.token)))._tag).toBe(
          "UnknownWebSocketSessionError",
        );
        expect(
          (yield* sessions.listActive()).some((row) => row.sessionId === old.dev.sessionId),
        ).toBe(true);
        const dev = yield* sessions.verify(newToken);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        return { dev, ticket };
      }).pipe(Effect.provide(layerRotated), Effect.scoped);

      const layerRemoved = yield* makeDiskSessionStoreLayer(baseDir);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(newToken)))._tag).toBe(
          "MalformedSessionTokenError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(rotated.ticket.token)))._tag).toBe(
          "UnknownWebSocketSessionError",
        );
        expect(
          (yield* sessions.listActive()).some((row) => row.sessionId === rotated.dev.sessionId),
        ).toBe(true);
      }).pipe(Effect.provide(layerRemoved), Effect.scoped);
    }),
  );

  it.effect("keeps the reusable token active after normal sessions expire", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const normal = yield* sessions.issue({ subject: "normal-session" });

      yield* TestClock.adjust(Duration.days(31));

      expect((yield* sessions.verify(token)).subject).toBe("reusable-dev-token");
      expect((yield* Effect.flip(sessions.verify(normal.token)))._tag).toBe(
        "SessionTokenExpiredError",
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerSessionStore({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect("reserves the desktop subject for verified grants", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const error = yield* sessions
        .issue(
          { subject: "desktop-bootstrap" },
          {
            method: "desktop-bootstrap",
            subject: "desktop-bootstrap",
            scopes: AuthStandardClientScopes,
            expiresAt: yield* DateTime.now,
          },
        )
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "SessionCredentialIssueError",
        cause: { _tag: "ReservedDesktopBootstrapSubjectError" },
      });
      expect(yield* sessions.listActive()).toEqual([]);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("issues and verifies signed browser session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        subject: "admin-test-subject",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
          ipAddress: "127.0.0.1",
        },
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("browser-session-cookie");
      expect(verified.subject).toBe("admin-test-subject");
      expect(verified.scopes).toEqual(["orchestration:read", "access:write"]);
      expect(verified.client.label).toBe("Desktop app");
      expect(verified.client.browser).toBe("Electron");
      expect(verified.expiresAt?.toString()).toBe(issued.expiresAt.toString());
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("carries a runtime-mode ceiling only on sessions issued with one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const capped = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        runtimeModeCeiling: "auto",
      });
      const uncapped = yield* sessions.issue({ method: "bearer-access-token" });

      expect((yield* sessions.verify(capped.token)).runtimeModeCeiling).toBe("auto");
      expect((yield* sessions.verify(uncapped.token)).runtimeModeCeiling).toBeUndefined();
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("keeps recorded scopes unchanged for both token versions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyScopes = ["orchestration:read", "terminal:operate", "review:write"] as const;
      const issued = yield* sessions.issue({ subject: "one-time-token", scopes: legacyScopes });
      // Accept prerelease v2 credentials without widening their recorded grant.
      const [encodedPayload] = issued.token.split(".");
      const currentClaims = base64UrlDecodeUtf8(encodedPayload!);
      expect(currentClaims).toContain('"v":1');
      const legacyPayload = base64UrlEncode(currentClaims.replace('"v":1', '"v":2'));
      const secret = yield* secrets.getOrCreateRandom("server-signing-key", 32);
      const legacyToken = `${legacyPayload}.${signPayload(legacyPayload, secret)}`;

      expect((yield* sessions.verify(issued.token)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(legacyToken)).scopes).toEqual(legacyScopes);
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("rejects malformed session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const error = yield* Effect.flip(sessions.verify("not-a-session-token"));

      expect(error._tag).toBe("MalformedSessionTokenError");
      expect(error.message).toContain("Malformed session token");
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("preserves repository failures while verifying session and websocket credentials", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "repository-failure",
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      const sessionError = yield* Effect.flip(sessions.verify(issued.token));
      const websocketError = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      const revokeError = yield* Effect.flip(sessions.revoke(issued.sessionId));
      const revokeOthersError = yield* Effect.flip(sessions.revokeAllExcept(issued.sessionId));

      expect(sessionError._tag).toBe("SessionCredentialVerificationError");
      expect(websocketError._tag).toBe("WebSocketTokenVerificationError");
      expect(sessionError.cause).toBe(repositoryFailure);
      expect(websocketError.cause).toBe(repositoryFailure);
      if (sessionError._tag === "SessionCredentialVerificationError") {
        expect(sessionError.sessionId).toBe(issued.sessionId);
      }
      if (websocketError._tag === "WebSocketTokenVerificationError") {
        expect(websocketError.sessionId).toBe(issued.sessionId);
      }
      expect(revokeError).toMatchObject({
        _tag: "SessionRevocationError",
        sessionId: issued.sessionId,
        cause: repositoryFailure,
      });
      expect(revokeOthersError).toMatchObject({
        _tag: "OtherSessionsRevocationError",
        currentSessionId: issued.sessionId,
        cause: repositoryFailure,
      });
    }).pipe(Effect.provide(layerFailingSessionLookupCredential)),
  );
  it.effect("verifies session tokens against the Effect clock", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "test-clock",
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("bearer-access-token");
      expect(verified.subject).toBe("test-clock");
      expect(verified.scopes).toEqual(AuthStandardClientScopes);
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("atomically replaces active sessions with the same subject and method", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* sessions.issue({
        subject: "admin-test-subject",
        method: "browser-session-cookie",
      });
      const [firstBearer, secondBearer] = yield* Effect.all(
        [
          sessions.issue({
            subject: "admin-test-subject",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
          sessions.issue({
            subject: "admin-test-subject",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const active = yield* sessions.listActive();
      const bearerVerification = yield* Effect.all([
        sessions.verify(firstBearer.token).pipe(Effect.option),
        sessions.verify(secondBearer.token).pipe(Effect.option),
      ]);

      expect(active).toHaveLength(2);
      expect(active.find((entry) => entry.sessionId === browser.sessionId)).toBeDefined();
      expect(
        active.filter(
          (entry) =>
            entry.subject === "admin-test-subject" && entry.method === "bearer-access-token",
        ),
      ).toHaveLength(1);
      expect(bearerVerification.filter(Option.isSome)).toHaveLength(1);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("keeps the previous session valid when replacement fails", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({
        subject: "admin-test-subject",
        method: "bearer-access-token",
      });
      yield* sql`
        CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
        BEGIN
          SELECT RAISE(ABORT, 'simulated insert failure');
        END
      `;

      const error = yield* sessions
        .issue({
          subject: "admin-test-subject",
          method: "bearer-access-token",
          replaceActiveForSubjectAndMethod: true,
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SessionCredentialIssueError");
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect.each(["insert", "revoke"] as const)(
    "keeps existing browser sessions valid when replacement cannot %s",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const previous = yield* sessions.issue({ subject: "one-time-token" });
        const unrelated = yield* sessions.issue({ subject: "one-time-token" });
        if (operation === "insert") {
          yield* sql`
            CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
            BEGIN
              SELECT RAISE(ABORT, 'simulated insert failure');
            END
          `;
        } else {
          yield* sql`
            CREATE TRIGGER reject_auth_session_revocation BEFORE UPDATE OF revoked_at ON auth_sessions
            BEGIN
              SELECT RAISE(ABORT, 'simulated revocation failure');
            END
          `;
        }

        const error = yield* sessions
          .issue({
            subject: "replacement-pairing",
            scopes: ["orchestration:read"],
            replaceSessionId: previous.sessionId,
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("SessionCredentialIssueError");
        expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
        expect((yield* sessions.verify(unrelated.token)).sessionId).toBe(unrelated.sessionId);
        expect((yield* sessions.listActive()).map((session) => session.sessionId).sort()).toEqual(
          [previous.sessionId, unrelated.sessionId].sort(),
        );
      }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  // With encrypted-only connections on, a new login is also saved in the device store.
  it.effect("keeps the previous session when the login replacing it can't be saved", () => {
    let full = false;
    const allowed = new Map<string, { issuedAt: number; expiresAt: number | null }>();
    const layerRequire = Layer.succeed(E2eRequire.E2eRequire, {
      current: () => ({ ...E2eRequire.OFF, enforced: true, sessions: allowed }),
      recordSession: (entry) =>
        full
          ? Effect.fail(new E2eDeviceStore.DeviceStoreError({ reason: "persist" }))
          : Effect.sync(() => void allowed.set(entry.id, { issuedAt: 0, expiresAt: null })),
      recordLink: () => Effect.void,
    });
    return Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const previous = yield* sessions.issue({ subject: "one-time-token" });
      const socket = yield* sessions
        .awaitInvalidation(previous.sessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const replacing = { subject: "one-time-token", replaceSessionId: previous.sessionId };

      full = true;
      expect((yield* Effect.flip(sessions.issue(replacing)))._tag).toBe(
        "SessionCredentialIssueError",
      );
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
      expect(socket.pollUnsafe()).toBeUndefined();

      full = false;
      const next = yield* sessions.issue(replacing);
      yield* Fiber.join(socket);
      expect((yield* sessions.verify(next.token)).sessionId).toBe(next.sessionId);
    }).pipe(Effect.scoped, Effect.provide(layerSessionStore().pipe(Layer.provide(layerRequire))));
  });

  it.effect(
    "refuses a forbidden subject when encrypted-only mode turns on before allow-listing it",
    () => {
      let enforced = false;
      const allowed = new Map<string, { issuedAt: number; expiresAt: number | null }>();
      let checks = 0;
      const layerRequire = Layer.succeed(E2eRequire.E2eRequire, {
        current: () => {
          checks += 1;
          // Turns on after the initial subject check in issue(), right before recordSession().
          if (checks === 2) enforced = true;
          return enforced
            ? {
                ...E2eRequire.OFF,
                enforced: true,
                guestsAllowed: false,
                notValidBefore: 0,
                sessions: allowed,
              }
            : E2eRequire.OFF;
        },
        recordSession: (entry) =>
          Effect.sync(() => void allowed.set(entry.id, { issuedAt: 0, expiresAt: null })),
        recordLink: () => Effect.void,
      });
      return Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const error = yield* Effect.flip(sessions.issue({ subject: "guest:share-1" }));
        expect(error._tag).toBe("SessionCredentialIssueError");
        expect(allowed.size).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layerSessionStore().pipe(Layer.provide(layerRequire))));
    },
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error._tag).toBe("WebSocketSessionExpiredError");
      if (error._tag === "WebSocketSessionExpiredError") {
        expect(error.sessionId).toBe(issued.sessionId);
        expect(error.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(error.observedAt.epochMilliseconds).toBeGreaterThan(
          error.expiresAt.epochMilliseconds,
        );
      }
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("includes expiry context when session and websocket tokens expire", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived-token",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId, {
        ttl: Duration.seconds(1),
      });

      yield* TestClock.adjust(Duration.seconds(2));

      const sessionError = yield* Effect.flip(sessions.verify(issued.token));
      const websocketError = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));

      expect(sessionError._tag).toBe("SessionTokenExpiredError");
      if (sessionError._tag === "SessionTokenExpiredError") {
        expect(sessionError.sessionId).toBe(issued.sessionId);
        expect(sessionError.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(sessionError.observedAt.epochMilliseconds).toBeGreaterThan(
          sessionError.expiresAt.epochMilliseconds,
        );
      }
      expect(websocketError._tag).toBe("WebSocketTokenExpiredError");
      if (websocketError._tag === "WebSocketTokenExpiredError") {
        expect(websocketError.sessionId).toBe(issued.sessionId);
        expect(websocketError.expiresAt.epochMilliseconds).toBe(
          websocket.expiresAt.epochMilliseconds,
        );
        expect(websocketError.observedAt.epochMilliseconds).toBeGreaterThan(
          websocketError.expiresAt.epochMilliseconds,
        );
      }
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "admin-test-subject",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });
      const clientWebSocket = yield* sessions.issueWebSocketToken(client.sessionId);

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(administrative.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));
      const revokedClientWebSocket = yield* Effect.flip(
        sessions.verifyWebSocketToken(clientWebSocket.token),
      );

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === administrative.sessionId)?.client
          .deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(administrative.sessionId);
      expect(revokedClient._tag).toBe("SessionTokenRevokedError");
      if (revokedClient._tag === "SessionTokenRevokedError") {
        expect(revokedClient.sessionId).toBe(client.sessionId);
        expect(revokedClient.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
      expect(revokedClientWebSocket._tag).toBe("WebSocketSessionRevokedError");
      if (revokedClientWebSocket._tag === "WebSocketSessionRevokedError") {
        expect(revokedClientWebSocket.sessionId).toBe(client.sessionId);
        expect(revokedClientWebSocket.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("counts only listed sessions when it revokes all others", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({ subject: "admin-test-subject" });
      // A phone's login is renewed every hour, and the ones before it stay saved.
      const first = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(first.sessionId);
      for (let hour = 0; hour < 5; hour += 1) {
        yield* TestClock.adjust(Duration.minutes(61));
        yield* sessions.issue(relaySessionInput);
      }
      const others = (yield* sessions.listActive()).length - 1;
      expect(others).toBe(2);
      expect(yield* sessions.revokeAllExcept(administrative.sessionId)).toBe(others);
      expect(yield* sessions.listActive()).toHaveLength(1);
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("persists lastConnectedAt on first connect and updates it after reconnect", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        subject: "reconnect-test",
        method: "bearer-access-token",
      });

      const beforeConnect = yield* sessions.listActive();
      expect(beforeConnect[0]?.lastConnectedAt).toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const firstConnect = yield* sessions.listActive();
      const firstConnectedAt = firstConnect[0]?.lastConnectedAt;

      expect(firstConnect[0]?.connected).toBe(true);
      expect(firstConnectedAt).not.toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const stillConnected = yield* sessions.listActive();

      expect(stillConnected[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* sessions.markDisconnected(issued.sessionId);
      yield* sessions.markDisconnected(issued.sessionId);
      const afterDisconnect = yield* sessions.listActive();

      expect(afterDisconnect[0]?.connected).toBe(false);
      expect(afterDisconnect[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const afterReconnect = yield* sessions.listActive();

      expect(afterReconnect[0]?.connected).toBe(true);
      expect(afterReconnect[0]?.lastConnectedAt).not.toBeNull();
      expect(afterReconnect[0]?.lastConnectedAt?.toString()).not.toBe(firstConnectedAt?.toString());
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps connected relay sessions visible through expiry and HTTP renewal", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const original = yield* sessions.issue(relaySessionInput);
      const websocket = yield* sessions.issueWebSocketToken(original.sessionId, {
        ttl: Duration.hours(2),
      });
      yield* sessions.verifyWebSocketToken(websocket.token);
      yield* sessions.markConnected(original.sessionId);
      const beforeExpiry = yield* sessions.listActive();
      expect(beforeExpiry).toHaveLength(1);
      expect(beforeExpiry[0]?.connected).toBe(true);

      yield* TestClock.adjust(Duration.minutes(61));

      expect(yield* sessions.listActive()).toEqual(beforeExpiry);
      expect(yield* Effect.flip(sessions.verify(original.token))).toMatchObject({
        _tag: "SessionTokenExpiredError",
      });
      expect(yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token))).toMatchObject({
        _tag: "WebSocketSessionExpiredError",
      });

      const renewed = yield* sessions.issue(relaySessionInput);
      const afterRenewal = yield* sessions.listActive();
      expect(renewed.sessionId).not.toBe(original.sessionId);
      expect(afterRenewal).toHaveLength(2);
      expect(afterRenewal).toEqual(
        expect.arrayContaining([
          beforeExpiry[0],
          expect.objectContaining({
            sessionId: renewed.sessionId,
            connected: false,
            lastConnectedAt: null,
          }),
        ]),
      );
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("a month after they ended, only the hourly renewals leave the database", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const count = sql<{ rows: number }>`SELECT COUNT(*) AS rows FROM auth_sessions`.pipe(
        Effect.map(([row]) => row!.rows),
      );
      const paired = yield* sessions.issue({
        subject: "one-time-token",
        method: "bearer-access-token",
        ttl: Duration.hours(1),
      });
      const cookie = yield* sessions.issue({ ttl: Duration.hours(1) });
      const old = yield* sessions.issue(relaySessionInput);
      // More than one batch of them, as months of hourly renewals leave behind.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        SELECT 'old-' || i, subject, scopes, method, issued_at, expires_at
        FROM auth_sessions, n WHERE session_id = ${old.sessionId}
      `;
      yield* TestClock.adjust(Duration.days(29));
      expect(yield* AuthSessions.pruneExpiredRenewals).toBe(0);
      const recent = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.days(2));
      const live = yield* sessions.issue(relaySessionInput);

      expect(yield* AuthSessions.pruneExpiredRenewals).toBe(1201);
      expect(yield* count).toBe(4);
      // Without its row an old token is refused all the same.
      expect(yield* Effect.flip(sessions.verify(old.token))).toMatchObject({
        _tag: "UnknownSessionTokenError",
      });
      expect(yield* Effect.flip(sessions.verify(recent.token))).toMatchObject({
        _tag: "SessionTokenExpiredError",
      });
      // A phone that comes back after a month is still told that its pairing only expired.
      expect(yield* Effect.flip(sessions.verify(paired.token))).toMatchObject({
        _tag: "SessionTokenExpiredError",
        pairedBearer: true,
      });
      expect(yield* Effect.flip(sessions.verify(cookie.token))).toMatchObject({
        _tag: "SessionTokenExpiredError",
      });
      expect((yield* sessions.verify(live.token)).sessionId).toBe(live.sessionId);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerSessionStore().pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect.each([1, 2])(
    "removes an expired session from listings and updates after its last of %s sockets closes",
    (socketCount) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const issued = yield* sessions.issue(relaySessionInput);
        const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );
        for (let index = 0; index < socketCount; index += 1) {
          yield* sessions.markConnected(issued.sessionId);
          expect(yield* Queue.take(changes)).toMatchObject({
            type: "clientUpserted",
            clientSession: { sessionId: issued.sessionId, connected: true },
          });
        }

        yield* TestClock.adjust(Duration.minutes(61));

        for (let remaining = socketCount - 1; remaining >= 0; remaining -= 1) {
          yield* sessions.markDisconnected(issued.sessionId);
          const change = yield* Queue.take(changes);
          const listed = yield* sessions.listActive();
          if (remaining > 0) {
            expect(change).toMatchObject({
              type: "clientUpserted",
              clientSession: { sessionId: issued.sessionId, connected: true },
            });
            expect(listed).toHaveLength(1);
            expect(listed[0]?.connected).toBe(true);
          } else {
            expect(change).toEqual({ type: "clientRemoved", sessionId: issued.sessionId });
            expect(listed).toEqual([]);
          }
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each(["revoke", "revokeAllExcept"] as const)(
    "removes expired connected sessions with %s",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const administrative = yield* sessions.issue({ subject: "admin-test-subject" });
        const client = yield* sessions.issue(relaySessionInput);
        yield* sessions.markConnected(client.sessionId);
        yield* TestClock.adjust(Duration.minutes(61));
        const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );

        if (operation === "revoke") {
          expect(yield* sessions.revoke(client.sessionId)).toBe(true);
        } else {
          expect(yield* sessions.revokeAllExcept(administrative.sessionId)).toBe(1);
        }

        expect(yield* Queue.take(changes)).toEqual({
          type: "clientRemoved",
          sessionId: client.sessionId,
        });
        const listed = yield* sessions.listActive();
        expect(listed).toHaveLength(1);
        expect(listed[0]?.sessionId).toBe(administrative.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("records client connection metadata without clearing prior values", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const issued = yield* sessions.issue({
        subject: "client-connection-test",
        method: "bearer-access-token",
      });
      const readRow = sql<{
        readonly surface: string | null;
        readonly appVersion: string | null;
      }>`
        SELECT client_surface AS "surface", client_app_version AS "appVersion"
        FROM auth_sessions
        WHERE session_id = ${issued.sessionId}
      `;

      yield* sessions.recordClientConnection(issued.sessionId, {
        surface: "mobile",
        appVersion: "1.2.0",
      });
      expect((yield* readRow)[0]).toEqual({ surface: "mobile", appVersion: "1.2.0" });

      // A partial report (old or minimal client) must not null out stored data.
      yield* sessions.recordClientConnection(issued.sessionId, { appVersion: "1.3.0" });
      expect((yield* readRow)[0]).toEqual({ surface: "mobile", appVersion: "1.3.0" });

      yield* sessions.recordClientConnection(issued.sessionId, {});
      expect((yield* readRow)[0]).toEqual({ surface: "mobile", appVersion: "1.3.0" });
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("rejects DPoP sessions without a proof key thumbprint on issue and verify", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const issueMissing = yield* Effect.flip(
        sessions.issue({
          subject: "cloud-connect",
          method: "dpop-access-token",
        }),
      );
      expect(issueMissing._tag).toBe("SessionCredentialIssueError");

      const issueBlank = yield* Effect.flip(
        sessions.issue({
          subject: "cloud-connect",
          method: "dpop-access-token",
          proofKeyThumbprint: "   ",
        }),
      );
      expect(issueBlank._tag).toBe("SessionCredentialIssueError");

      const valid = yield* sessions.issue(relaySessionInput);
      const signingKey = Option.getOrThrow(yield* secretStore.get("server-signing-key"));
      const decoded = JSON.parse(base64UrlDecodeUtf8(valid.token.split(".")[0]!)) as Record<
        string,
        unknown
      >;
      delete decoded.jkt;
      const encoded = base64UrlEncode(JSON.stringify(decoded));
      const tamperedToken = `${encoded}.${signPayload(encoded, signingKey)}`;

      const verifyError = yield* Effect.flip(sessions.verify(tamperedToken));
      expect(verifyError._tag).toBe("InvalidSessionTokenPayloadError");
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-dpop-jkt"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("rejects sessions when persisted subject/method or expiry disagrees with claims", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const issued = yield* sessions.issue({
        subject: "one-time-token",
        method: "bearer-access-token",
        ttl: Duration.hours(1),
      });

      yield* sql`
        UPDATE auth_sessions
        SET subject = ${"guest:tampered"}
        WHERE session_id = ${issued.sessionId}
      `;
      const subjectMismatch = yield* Effect.flip(sessions.verify(issued.token));
      expect(subjectMismatch._tag).toBe("UnknownSessionTokenError");

      yield* sql`
        UPDATE auth_sessions
        SET subject = ${"one-time-token"},
            expires_at = ${"1970-01-01T00:00:00.000Z"}
        WHERE session_id = ${issued.sessionId}
      `;
      const dbExpired = yield* Effect.flip(sessions.verify(issued.token));
      expect(dbExpired._tag).toBe("SessionTokenExpiredError");
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-db-consistency"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );
});
