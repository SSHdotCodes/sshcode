import {
  AuthStandardClientScopes,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  fetchRemoteEnvironmentDescriptor,
  fetchRecentRemoteEnvironmentDescriptor,
  layerRecentEnvironmentDescriptors,
  RecentEnvironmentDescriptors,
  RECENT_DESCRIPTOR_TTL_MS,
} from "@t3tools/client-runtime/environment";
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import { __resetDesktopPrimaryAuthForTests } from "../environments/primary/desktopAuth";
import * as Effect from "effect/Effect";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Wakeups,
} from "@t3tools/client-runtime/connection";

import {
  connectionHttpClient,
  layerPlatformConnectionSource,
  layerWakeups,
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  isRejectedBootstrapCredentialError,
  isRejectedSecondaryBootstrap,
  mapDesktopConnectionWakeup,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  primaryRegistrationToRetainAfterTopologyRead,
  provisionDesktopSshEnvironment,
  type CachedSshSession,
  readPrimaryEnvironmentTargetResult,
  secondaryRegistrationsToRetainAfterTopologyRead,
  secondaryBearerExpiresAtEpochMs,
  secondaryBearerRefreshAtEpochMs,
  WEB_HIDDEN_RECONNECT_AFTER_MS,
  webVisibilityWakeup,
} from "./platform.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

function makeBridge(
  calls: string[],
  options?: { readonly failDescriptor?: boolean },
): DesktopBridge {
  return {
    ensureSshEnvironment: async (target: DesktopSshEnvironmentTarget) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: "pairing-token",
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect("fetches the descriptor before consuming the one-time credential", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const provisioned = yield* provisionDesktopSshEnvironment(makeBridge(calls), TARGET);

      expect(provisioned.environmentId).toBe(EnvironmentId.make("environment-ssh"));
      expect(calls).toEqual(["ensure", "descriptor", "token"]);
    }),
  );

  it.effect("does not consume the credential when adding a route to a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* provisionDesktopSshEnvironment(
        makeBridge(calls),
        TARGET,
        EnvironmentId.make("some-other-machine"),
      ).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );

  it.effect("does not consume the credential when descriptor discovery fails", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      yield* provisionDesktopSshEnvironment(
        makeBridge(calls, { failDescriptor: true }),
        TARGET,
      ).pipe(Effect.flip);

      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );

  it.effect("tries a failed start again, and gives up only on a cancelled password question", () =>
    Effect.gen(function* () {
      const failWith = (message: string) =>
        provisionDesktopSshEnvironment(
          { ...makeBridge([]), ensureSshEnvironment: () => Promise.reject(new Error(message)) },
          TARGET,
        ).pipe(Effect.flip);

      const failedStart = yield* failWith(
        "SSH command failed (exit 1). Remote server log: 2 scheduled runs cancelled",
      );
      expect(failedStart._tag).toBe("ConnectionTransientError");

      for (const message of [
        "SSH authentication cancelled for devbox.",
        "SSH authentication was cancelled because the app window closed.",
        "SSH authentication cancelled.",
      ]) {
        expect((yield* failWith(message))._tag).toBe("ConnectionBlockedError");
      }
    }),
  );

  it.effect("reuses cached SSH bearer sessions across reconnects without re-pairing", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      let sessionValid = true;
      let reachedEnvironment = EnvironmentId.make("environment-ssh");
      let tokenSeq = 0;
      const descriptorBridge = makeBridge(calls);
      const bridge = {
        fetchSshEnvironmentDescriptor: async (httpBaseUrl: string) => ({
          ...(await descriptorBridge.fetchSshEnvironmentDescriptor(httpBaseUrl)),
          environmentId: reachedEnvironment,
        }),
        ensureSshEnvironment: async (
          target: DesktopSshEnvironmentTarget,
          options?: { readonly issuePairingToken?: boolean },
        ) => {
          calls.push(options?.issuePairingToken ? "ensure:pair" : "ensure:reuse");
          return {
            target,
            httpBaseUrl: "http://127.0.0.1:3201/",
            wsBaseUrl: "ws://127.0.0.1:3201/",
            pairingToken: options?.issuePairingToken ? `pair-${++tokenSeq}` : null,
          };
        },
        bootstrapSshBearerSession: async () => {
          calls.push("token");
          return {
            access_token: `bearer-${tokenSeq}`,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token" as const,
            token_type: "Bearer" as const,
            expires_in: 3_600,
            scope: AuthStandardClientScopes.join(" "),
          };
        },
        fetchSshSessionState: async () => {
          calls.push("session");
          return {
            authenticated: sessionValid,
            auth: { policy: "desktop-managed-local", bootstrapMethods: [] },
          } as never;
        },
      };
      const cache = new Map<string, CachedSshSession>();
      const expectedEnvironmentId = reachedEnvironment;

      // Cold prepare mints a pairing credential and caches the bearer token.
      const first = yield* prepareDesktopSshEnvironment(
        bridge,
        TARGET,
        cache,
        expectedEnvironmentId,
      );
      expect(first.bearerToken).toBe("bearer-1");
      expect(calls).toEqual(["ensure:pair", "descriptor", "token"]);

      // Reconnect reuses the cached bearer token without requesting a pairing token.
      calls.length = 0;
      const second = yield* prepareDesktopSshEnvironment(
        bridge,
        TARGET,
        cache,
        expectedEnvironmentId,
      );
      expect(second.bearerToken).toBe("bearer-1");
      expect(calls).toEqual(["ensure:reuse", "descriptor", "session"]);

      // Expired/revoked bearer falls back to issuing a fresh pairing token.
      calls.length = 0;
      sessionValid = false;
      const third = yield* prepareDesktopSshEnvironment(
        bridge,
        TARGET,
        cache,
        expectedEnvironmentId,
      );
      expect(third.bearerToken).toBe("bearer-2");
      expect(calls).toEqual([
        "ensure:reuse",
        "descriptor",
        "session",
        "ensure:pair",
        "descriptor",
        "token",
      ]);

      // The same loopback URL can now forward to a different environment.
      calls.length = 0;
      reachedEnvironment = EnvironmentId.make("different-ssh-environment");
      const result = yield* prepareDesktopSshEnvironment(
        bridge,
        TARGET,
        cache,
        expectedEnvironmentId,
      ).pipe(Effect.result);
      expect(calls).toEqual(["ensure:reuse", "descriptor"]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "configuration" } });
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("refreshes a secondary bearer before it expires", () => {
    const issuedAtEpochMs = 10_000;
    const refreshAtEpochMs = secondaryBearerRefreshAtEpochMs(issuedAtEpochMs, 60);
    const expiresAtEpochMs = secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, 60);
    const cached = {
      expiresAtEpochMs,
      signature: "secondary-signature",
      registration,
      refreshAtEpochMs,
    };

    expect(refreshAtEpochMs).toBe(65_000);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 64_999)).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 65_000)).toBe(false);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, cached.signature, 69_999),
    ).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, cached.signature, 70_000),
    ).toBe(false);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "other-signature", 69_999),
    ).toBe(false);
  });

  it("does not cache credentials whose lifetime is shorter than the refresh skew", () => {
    const refreshAtEpochMs = secondaryBearerRefreshAtEpochMs(10_000, 3);
    const cached = {
      expiresAtEpochMs: secondaryBearerExpiresAtEpochMs(10_000, 3),
      signature: "secondary-signature",
      registration,
      refreshAtEpochMs,
    };

    expect(refreshAtEpochMs).toBe(10_000);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 10_000)).toBe(false);
  });

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", bootstraps: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("backs off on a rejected signature and retries it on a growing, capped delay", () => {
    const signature = "http://a|ws://a|old-token";
    const first = nextRejectedSecondaryBootstrap(undefined, signature, 0);

    expect(isRejectedSecondaryBootstrap(first, signature, 59_999)).toBe(true);
    // A backend restarted on the same port accepts the same token again, so it is retried.
    expect(isRejectedSecondaryBootstrap(first, signature, 60_000)).toBe(false);

    const second = nextRejectedSecondaryBootstrap(first, signature, 60_000);
    expect(second.retryAtEpochMs).toBe(180_000);

    let backoff = second;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      backoff = nextRejectedSecondaryBootstrap(backoff, signature, 0);
    }
    expect(backoff.delayMs).toBe(30 * 60_000);
  });

  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });

  it("treats only authentication rejections as a dead credential", () => {
    expect(
      isRejectedBootstrapCredentialError(
        new ConnectionBlockedError({ reason: "authentication", detail: "invalid" }),
      ),
    ).toBe(true);
    expect(
      isRejectedBootstrapCredentialError(
        new ConnectionTransientError({ reason: "endpoint-unavailable", detail: "booting" }),
      ),
    ).toBe(false);
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    // Cached by endpoint: a rotated token reuses the bearer instead of
    // dropping the environment (and its drafts) when the new token is rejected.
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://b|ws://b", 16_000),
    ).toBe(false);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});

describe("primary topology cache", () => {
  const registration = {} as never;
  const cached = {
    signature: "primary|http://127.0.0.1:3773/|ws://127.0.0.1:3773/",
    registration,
  };
  const previous = new Map([[PRIMARY_LOCAL_ENVIRONMENT_ID, cached]]);

  it("captures synchronous primary target read failures", () => {
    const cause = new Error("invalid primary target");

    expect(
      readPrimaryEnvironmentTargetResult(() => {
        throw cause;
      }),
    ).toEqual({ _tag: "Failure", cause });
  });

  it("retains the cached primary after a transient topology read failure", () => {
    expect(
      primaryRegistrationToRetainAfterTopologyRead(previous, {
        _tag: "Failure",
        cause: new Error("IPC unavailable"),
      }),
    ).toBe(cached);
  });

  it("treats a successful primary absence as authoritative removal", () => {
    expect(
      primaryRegistrationToRetainAfterTopologyRead(previous, {
        _tag: "Success",
        target: null,
      }),
    ).toBeUndefined();
  });
});

it.effect("a descriptor request can pass a stalled copy in the browser cache", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const client = connectionHttpClient(yield* HttpClient.HttpClient);
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: "https://studio.example.test",
      connecting: "direct",
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit" }),
      Effect.provideService(FetchHttpClient.Fetch, async (_, init) => {
        // Chromium serializes simultaneous GETs for the same cache entry.
        if (++attempts === 1 || init?.cache !== "no-store") return new Promise<Response>(() => {});
        expect(init.credentials).toBe("omit");
        return Response.json({
          environmentId: "studio",
          label: "Studio",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        });
      }),
      Effect.forkChild,
    );
    yield* TestClock.adjust("600 millis");
    expect(descriptor.pollUnsafe()).toBeDefined();
    expect((yield* Fiber.join(descriptor)).environmentId).toBe("studio");
    expect(attempts).toBe(2);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

describe("platform startup isolation", { concurrent: false }, () => {
  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    vi.unstubAllGlobals();
  });

  it.effect("uses one fresh descriptor for discovery and the first connection only", () => {
    const httpBaseUrl = "http://127.0.0.1:42123/";
    vi.stubGlobal("window", {
      location: { href: httpBaseUrl, origin: new URL(httpBaseUrl).origin },
    });
    const fetch = vi.fn(async () =>
      Response.json({
        environmentId: "local-test",
        label: "This computer",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    return Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const discovered = yield* source.registrations.pipe(Stream.runHead);
      expect(Option.getOrThrow(discovered)[0]?.target.environmentId).toBe("local-test");
      const recent = yield* Effect.serviceOption(RecentEnvironmentDescriptors);
      const connect = fetchRecentRemoteEnvironmentDescriptor(recent, { httpBaseUrl });
      expect((yield* connect).environmentId).toBe("local-test");
      expect(fetch).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(RECENT_DESCRIPTOR_TTL_MS);
      yield* connect;
      expect(fetch).toHaveBeenCalledTimes(2);
    }).pipe(
      Effect.provide(
        Layer.merge(layerPlatformConnectionSource, layerRecentEnvironmentDescriptors).pipe(
          Layer.provideMerge(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
    );
  });

  it.effect("discovers the public primary without waiting for desktop sign-in", () => {
    const signIn = vi.fn(() => new Promise<string>(() => {}));
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:42123/", origin: "http://127.0.0.1:42123" },
      desktopBridge: {
        getLocalEnvironmentBootstraps: () => [
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: "This Mac",
            httpBaseUrl: "http://127.0.0.1:42123/",
            wsBaseUrl: "ws://127.0.0.1:42123/",
          },
        ],
        getLocalEnvironmentBearerToken: signIn,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          environmentId: "local-test",
          label: "This Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      ),
    );
    return Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const pending = yield* source.registrations.pipe(
        Stream.filter((entries) => entries.length > 0),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      expect(pending.pollUnsafe()).toBeDefined();
      const first = yield* Fiber.join(pending);
      expect(Option.getOrThrow(first).map((entry) => entry.target.environmentId)).toEqual([
        "local-test",
      ]);
      expect(signIn).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(layerPlatformConnectionSource),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
    );
  });
  it.effect(
    "updates the primary immediately on main-process push while a desktop secondary stalls",
    () => {
      let primaryPort = 42123;
      let notifyBootstrapsChanged: (() => void) | undefined;
      const bootstrapReads = vi.fn(() => [
        {
          id: PRIMARY_LOCAL_ENVIRONMENT_ID,
          label: "This Mac",
          httpBaseUrl: `http://127.0.0.1:${primaryPort}/`,
          wsBaseUrl: `ws://127.0.0.1:${primaryPort}/`,
        },
        {
          id: "wsl:test",
          label: "Stalled secondary",
          httpBaseUrl: "http://127.0.0.1:42124/",
          wsBaseUrl: "ws://127.0.0.1:42124/",
          bootstrapToken: "fake-bootstrap",
        },
      ]);
      vi.stubGlobal("window", {
        location: { href: "http://127.0.0.1:42123/", origin: "http://127.0.0.1:42123" },
        desktopBridge: {
          getLocalEnvironmentBootstraps: bootstrapReads,
          onLocalEnvironmentBootstrapsChanged: (listener: () => void) => {
            notifyBootstrapsChanged = listener;
            return () => {
              notifyBootstrapsChanged = undefined;
            };
          },
          getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request, init?: RequestInit) => {
          const address = new URL(String(url));
          if (address.port === "42124")
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
            });
          return Promise.resolve(
            Response.json({
              environmentId: `local-${address.port}`,
              label: "This Mac",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          );
        }),
      );
      return Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const snapshots: string[][] = [];
        const firstPrimary = yield* Deferred.make<void>();
        const changedPrimary = yield* Deferred.make<void>();
        yield* source.registrations.pipe(
          Stream.runForEach((entries) =>
            Effect.gen(function* () {
              const ids = entries.map((entry) => String(entry.target.environmentId));
              snapshots.push(ids);
              if (ids.includes("local-42123")) yield* Deferred.succeed(firstPrimary, undefined);
              if (ids.includes("local-42125")) yield* Deferred.succeed(changedPrimary, undefined);
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(firstPrimary);
        expect(snapshots.some((ids) => ids.includes("local-42123"))).toBe(true);
        expect(notifyBootstrapsChanged).toBeDefined();
        primaryPort = 42125;
        notifyBootstrapsChanged?.();
        yield* Deferred.await(changedPrimary);
        expect(snapshots.some((ids) => ids.includes("local-42125"))).toBe(true);
      }).pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    },
  );

  it.effect(
    "retries primary discovery after the local server initially refuses connections, and emits nothing until it answers",
    () => {
      vi.stubGlobal("window", {
        location: { href: "http://127.0.0.1:42123/", origin: "http://127.0.0.1:42123" },
      });
      const refused = Deferred.makeUnsafe<void>();
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(async () => {
          Deferred.doneUnsafe(refused, Effect.void);
          throw new TypeError("connection refused");
        })
        .mockImplementation(async () =>
          Response.json({
            environmentId: "local-recovered",
            label: "This Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        );
      vi.stubGlobal("fetch", fetchMock);
      return Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        // The first emission settles the registry (rule K): an empty one would say this device
        // saves nothing while its local computer is still starting.
        const pending = yield* source.registrations.pipe(Stream.runHead, Effect.forkChild);
        yield* Deferred.await(refused);
        // Fast initial discovery retry recovers in 100ms instead of waiting a full 3s poll tick.
        for (let step = 0; step < 20 && pending.pollUnsafe() === undefined; step += 1) {
          yield* TestClock.adjust("100 millis");
          yield* Effect.yieldNow;
        }
        expect(
          Option.getOrThrow(yield* Fiber.join(pending)).map((entry) => entry.target.environmentId),
        ).toEqual(["local-recovered"]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      }).pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    },
  );

  it.effect("does not poll desktop secondary bootstraps on macOS", () => {
    const bootstrapReads = vi.fn(() => [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: "This Mac",
        httpBaseUrl: "http://127.0.0.1:42123/",
        wsBaseUrl: "ws://127.0.0.1:42123/",
      },
    ]);
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:42123/", origin: "http://127.0.0.1:42123" },
      desktopBridge: {
        getClientPlatform: () => "darwin",
        getLocalEnvironmentBootstraps: bootstrapReads,
        getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          environmentId: "local-mac",
          label: "This Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      ),
    );
    return Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const discovered = yield* Deferred.make<void>();
      yield* source.registrations.pipe(
        Stream.runForEach((entries) =>
          entries.some((entry) => entry.target.environmentId === "local-mac")
            ? Deferred.succeed(discovered, undefined)
            : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(discovered);
      // Only the single primary poll read bootstraps; secondary polling did not run.
      expect(bootstrapReads).toHaveBeenCalledTimes(1);
    }).pipe(
      Effect.provide(layerPlatformConnectionSource),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
    );
  });

  it.effect(
    "uses a 60s fallback instead of 3s sendSync polling and does not re-emit unchanged registrations",
    () => {
      const bootstrapReads = vi.fn(() => [
        {
          id: PRIMARY_LOCAL_ENVIRONMENT_ID,
          label: "This Mac",
          httpBaseUrl: "http://127.0.0.1:42123/",
          wsBaseUrl: "ws://127.0.0.1:42123/",
        },
      ]);
      vi.stubGlobal("window", {
        location: { href: "http://127.0.0.1:42123/", origin: "http://127.0.0.1:42123" },
        desktopBridge: {
          getClientPlatform: () => "darwin",
          getLocalEnvironmentBootstraps: bootstrapReads,
          onLocalEnvironmentBootstrapsChanged: () => () => undefined,
          getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            environmentId: "local-mac",
            label: "This Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        ),
      );
      return Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const emissions: Array<ReadonlyArray<string>> = [];
        const discovered = yield* Deferred.make<void>();
        yield* source.registrations.pipe(
          Stream.runForEach((entries) => {
            const ids = entries.map((entry) => String(entry.target.environmentId));
            emissions.push(ids);
            return ids.includes("local-mac")
              ? Deferred.succeed(discovered, undefined).pipe(Effect.asVoid)
              : Effect.void;
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(discovered);
        const countAfterDiscovery = emissions.length;
        expect(bootstrapReads).toHaveBeenCalledTimes(1);
        // Advancing 59s with unchanged topology triggers zero extra sync IPC polls.
        yield* TestClock.adjust("59 seconds");
        expect(bootstrapReads).toHaveBeenCalledTimes(1);
        // At 60s, the single slow fallback check runs, without re-emitting unchanged registrations.
        yield* TestClock.adjust("1 seconds");
        expect(bootstrapReads).toHaveBeenCalledTimes(2);
        expect(emissions.length).toBe(countAfterDiscovery);
      }).pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    },
  );

  it.effect(
    "keeps a 3-second retry while a secondary backend fails transiently and drops back to 60s once resolved",
    () => {
      const bootstraps = [
        {
          id: PRIMARY_LOCAL_ENVIRONMENT_ID,
          label: "Windows",
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          bootstrapToken: "primary-token",
        },
        {
          id: "wsl:ubuntu",
          label: "Ubuntu (WSL)",
          httpBaseUrl: "http://127.0.0.1:4773/",
          wsBaseUrl: "ws://127.0.0.1:4773/",
          bootstrapToken: "secondary-token",
        },
      ];
      const bootstrapReads = vi.fn(() => bootstraps);
      vi.stubGlobal("window", {
        location: { href: "http://127.0.0.1:3773/", origin: "http://127.0.0.1:3773" },
        desktopBridge: {
          getClientPlatform: () => "win32",
          getLocalEnvironmentBootstraps: bootstrapReads,
          onLocalEnvironmentBootstrapsChanged: () => () => undefined,
          getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
        },
      });
      let wslDescriptorAttempts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith("http://127.0.0.1:3773/")) {
            return Response.json({
              environmentId: "local-win",
              label: "Windows",
              platform: { os: "windows", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            });
          }
          if (url.includes("/.well-known/t3/environment")) {
            wslDescriptorAttempts += 1;
            if (wslDescriptorAttempts === 1) {
              throw new TypeError("transient connection refused");
            }
            return Response.json({
              environmentId: "wsl-ubuntu-env",
              label: "Ubuntu (WSL)",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            });
          }
          return Response.json({
            access_token: "wsl-bearer",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: AuthStandardClientScopes.join(" "),
          });
        }),
      );
      return Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const initialPassesDone = yield* Deferred.make<void>();
        const wslReady = yield* Deferred.make<void>();
        yield* source.registrations.pipe(
          Stream.runForEach((entries) => {
            const ids = new Set(entries.map((entry) => String(entry.target.environmentId)));
            // Nothing is emitted before the primary pass; the secondary pass has failed once
            // by the time the primary's emission arrives, or emits right after it.
            if (ids.has("local-win") && wslDescriptorAttempts >= 1) {
              Deferred.doneUnsafe(initialPassesDone, Effect.void);
            }
            return ids.has("wsl-ubuntu-env")
              ? Deferred.succeed(wslReady, undefined).pipe(Effect.asVoid)
              : Effect.void;
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(initialPassesDone);
        expect(wslDescriptorAttempts).toBe(1);
        yield* Effect.yieldNow;
        // After the first transient failure, advancing 3s (not 60s) retries and discovers WSL.
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(wslReady);
        expect(wslDescriptorAttempts).toBe(2);
        // Once all backends are resolved, advancing 55s triggers zero extra sync bootstrap polls.
        const readsAfterResolved = bootstrapReads.mock.calls.length;
        yield* TestClock.adjust("55 seconds");
        expect(bootstrapReads.mock.calls.length).toBe(readsAfterResolved);
      }).pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    },
  );

  it.effect("keeps a WSL computer while its server starts again without an address", () => {
    const wslAt = (port: number, bootstrapToken: string) => ({
      id: "wsl:ubuntu",
      label: "WSL (Ubuntu)",
      httpBaseUrl: `http://127.0.0.1:${port}/`,
      wsBaseUrl: `ws://127.0.0.1:${port}/`,
      bootstrapToken,
    });
    // What the app reports until WSL itself is up again.
    const wslStarting = {
      id: "wsl:ubuntu",
      label: "WSL (default distro)",
      httpBaseUrl: null,
      wsBaseUrl: null,
    };
    let wsl: ReturnType<typeof wslAt> | typeof wslStarting | undefined = wslAt(4773, "first");
    let failPort4775 = false;
    let notifyBootstrapsChanged = () => {};
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1:3773/", origin: "http://127.0.0.1:3773" },
      desktopBridge: {
        getClientPlatform: () => "win32",
        getLocalEnvironmentBootstraps: () => [
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: "Windows",
            httpBaseUrl: "http://127.0.0.1:3773/",
            wsBaseUrl: "ws://127.0.0.1:3773/",
          },
          ...(wsl === undefined ? [] : [wsl]),
        ],
        onLocalEnvironmentBootstrapsChanged: (listener: () => void) => {
          notifyBootstrapsChanged = listener;
          return () => undefined;
        },
        getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (failPort4775 && url.startsWith("http://127.0.0.1:4775/")) {
          throw new TypeError("connection refused");
        }
        const isPrimary = url.startsWith("http://127.0.0.1:3773/");
        if (url.includes("/.well-known/t3/environment") || isPrimary) {
          return Response.json({
            environmentId: isPrimary ? "local-win" : "wsl-ubuntu-env",
            label: isPrimary ? "Windows" : "Ubuntu",
            platform: { os: isPrimary ? "windows" : "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          });
        }
        return Response.json({
          access_token: "wsl-bearer",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: AuthStandardClientScopes.join(" "),
        });
      }),
    );
    return Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      const seen: Array<string | undefined> = [];
      yield* source.registrations.pipe(
        Stream.runForEach((entries) =>
          Effect.sync(() => {
            const entry = entries.find(
              ({ target }) => String(target.environmentId) === "wsl-ubuntu-env",
            );
            seen.push(
              entry?._tag === "BearerConnectionRegistration"
                ? entry.profile.httpBaseUrl
                : entry === undefined
                  ? undefined
                  : "offline",
            );
          }),
        ),
        Effect.forkChild,
      );
      const settle = Effect.gen(function* () {
        for (let step = 0; step < 10; step++) {
          yield* TestClock.adjust("500 millis");
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        }
      });
      yield* settle;
      expect(seen.at(-1)).toBe("http://127.0.0.1:4773/");

      seen.length = 0;
      wsl = wslStarting;
      notifyBootstrapsChanged();
      yield* settle;
      // Kept registered so saved chats and drafts stay intact, but without the abandoned
      // address or bearer token so another program on port 4773 cannot receive it.
      expect(seen.at(-1)).toBe("offline");

      wsl = wslAt(4774, "second");
      notifyBootstrapsChanged();
      yield* settle;
      expect(seen.at(-1)).toBe("http://127.0.0.1:4774/");

      // Moving to a new port that has not started answering yet must also drop the old port.
      seen.length = 0;
      failPort4775 = true;
      wsl = wslAt(4775, "third");
      notifyBootstrapsChanged();
      yield* settle;
      expect(seen.at(-1)).toBe("offline");

      // Switched off in Settings, it does leave.
      wsl = undefined;
      notifyBootstrapsChanged();
      yield* settle;
      expect(seen.at(-1)).toBeUndefined();
    }).pipe(
      Effect.provide(layerPlatformConnectionSource),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
    );
  });

  it.effect(
    "a renewal that fails keeps the 3-second cadence instead of reading ten times a second",
    () => {
      // Bug covered: a registration kept after a failed renewal still carried its elapsed
      // refresh deadline, which won over the retry interval and re-ran the pass every 100 ms.
      const bootstraps = [
        {
          id: PRIMARY_LOCAL_ENVIRONMENT_ID,
          label: "Windows",
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          bootstrapToken: "primary-token",
        },
        {
          id: "wsl:ubuntu",
          label: "Ubuntu (WSL)",
          httpBaseUrl: "http://127.0.0.1:4773/",
          wsBaseUrl: "ws://127.0.0.1:4773/",
          bootstrapToken: "secondary-token",
        },
      ];
      const bootstrapReads = vi.fn(() => bootstraps);
      vi.stubGlobal("window", {
        location: { href: "http://127.0.0.1:3773/", origin: "http://127.0.0.1:3773" },
        desktopBridge: {
          getClientPlatform: () => "win32",
          getLocalEnvironmentBootstraps: bootstrapReads,
          onLocalEnvironmentBootstrapsChanged: () => () => undefined,
          getLocalEnvironmentBearerToken: async () => "fake-primary-bearer",
        },
      });
      let outage = false;
      let wslDescriptorAttempts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith("http://127.0.0.1:3773/")) {
            return Response.json({
              environmentId: "local-win",
              label: "Windows",
              platform: { os: "windows", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            });
          }
          if (url.includes("/.well-known/t3/environment")) {
            wslDescriptorAttempts += 1;
            if (outage) throw new TypeError("connection refused during the outage");
            return Response.json({
              environmentId: "wsl-ubuntu-env",
              label: "Ubuntu (WSL)",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            });
          }
          if (outage) throw new TypeError("connection refused during the outage");
          return Response.json({
            access_token: "wsl-bearer",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            // Renewal is due five seconds before this: 55 s after it was issued.
            expires_in: 60,
            scope: AuthStandardClientScopes.join(" "),
          });
        }),
      );
      return Effect.gen(function* () {
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const wslReady = yield* Deferred.make<void>();
        yield* source.registrations.pipe(
          Stream.runForEach((entries) =>
            entries.some((entry) => String(entry.target.environmentId) === "wsl-ubuntu-env")
              ? Deferred.succeed(wslReady, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(wslReady);
        outage = true;
        // Up to the renewal deadline, where the first renewal attempt fails.
        yield* TestClock.adjust("55 seconds");
        yield* Effect.yieldNow;
        const attemptsAtDeadline = wslDescriptorAttempts;
        const readsAtDeadline = bootstrapReads.mock.calls.length;
        expect(attemptsAtDeadline).toBe(2);
        // The old bearer is still valid for five more seconds. Two and a half of them pass,
        // in steps so each pass's requests can settle: at 100 ms a pass that is about 25
        // more attempts; at the retry cadence it is none.
        for (let step = 0; step < 25; step++) {
          yield* TestClock.adjust("100 millis");
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        }
        expect(wslDescriptorAttempts).toBe(attemptsAtDeadline);
        expect(bootstrapReads.mock.calls.length).toBe(readsAtDeadline);
        // And the retry does come, three seconds after the failure.
        for (let step = 0; step < 6; step++) {
          yield* TestClock.adjust("100 millis");
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        }
        expect(wslDescriptorAttempts).toBe(attemptsAtDeadline + 1);
      }).pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    },
  );
});

describe("the desktop app's own server at launch", { concurrent: false }, () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A launch whose server answers with `answer` once `up`, after one that saw `environment-mine`. */
  const launch = (input: { readonly hostId: () => string; readonly answer: string }) => {
    const saved = new Map([
      [
        "t3code:desktop-primary-identity",
        JSON.stringify({ environmentId: "environment-mine", label: "This Mac" }),
      ],
    ]);
    const world = { up: false, port: 42123, saved, addresses: [] as string[] };
    vi.stubGlobal("window", {
      location: { href: "t3code://app/", origin: "t3code://app" },
      localStorage: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => void saved.set(key, value),
      },
      desktopBridge: {
        getClientPlatform: () => "darwin",
        getHostEnvironmentId: async () => input.hostId(),
        getLocalEnvironmentBootstraps: () => [
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: "This Mac",
            httpBaseUrl: `http://127.0.0.1:${world.port}/`,
            wsBaseUrl: `ws://127.0.0.1:${world.port}/`,
          },
        ],
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!world.up) throw new TypeError("connection refused");
        return Response.json({
          environmentId: input.answer,
          label: "Renamed Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        });
      }),
    );
    const seen: string[][] = [];
    const follow = Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      yield* source.registrations.pipe(
        Stream.runForEach((entries) =>
          Effect.sync(() => {
            seen.push(entries.map(({ target }) => `${target.environmentId} ${target.label}`));
            for (const { target } of entries) {
              if (target._tag === "PrimaryConnectionTarget") {
                world.addresses.push(target.httpBaseUrl);
              }
            }
          }),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
    });
    const provide = <A, E>(
      effect: Effect.Effect<A, E, PlatformConnectionSource.PlatformConnectionSource>,
    ) =>
      effect.pipe(
        Effect.provide(layerPlatformConnectionSource),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      );
    return { world, seen, follow, provide };
  };

  it.effect("is known from the last launch before it answers", () => {
    const { world, seen, follow, provide } = launch({
      hostId: () => "environment-mine",
      answer: "environment-mine",
    });
    return provide(
      Effect.gen(function* () {
        yield* follow;
        expect(seen).toEqual([["environment-mine This Mac"]]);
        world.up = true;
        yield* TestClock.adjust("4 seconds");
        expect(seen.at(-1)).toEqual(["environment-mine Renamed Mac"]);
        expect(world.saved.get("t3code:desktop-primary-identity")).toContain("Renamed Mac");
      }),
    );
  });

  it.effect("stays while it starts again on another port", () => {
    const { world, seen, follow, provide } = launch({
      hostId: () => "environment-mine",
      answer: "environment-mine",
    });
    return provide(
      Effect.gen(function* () {
        world.up = true;
        yield* follow;
        yield* TestClock.adjust("4 seconds");
        expect(seen.at(-1)).toEqual(["environment-mine Renamed Mac"]);
        world.up = false;
        world.port = 42125;
        yield* TestClock.adjust("70 seconds");
        // An empty list would delete its saved chats and the drafts typed for it.
        expect(seen).not.toContainEqual([]);
        expect(world.addresses.at(-1)).toBe("http://127.0.0.1:42123/");
        world.up = true;
        yield* TestClock.adjust("4 seconds");
        expect(seen).not.toContainEqual([]);
        expect(world.addresses.at(-1)).toBe("http://127.0.0.1:42125/");
      }),
    );
  });

  it.effect("is not guessed when the app's folder names another one", () => {
    const { world, seen, follow, provide } = launch({
      hostId: () => "environment-new",
      answer: "environment-new",
    });
    return provide(
      Effect.gen(function* () {
        yield* follow;
        expect(seen).toEqual([]);
        world.up = true;
        yield* TestClock.adjust("4 seconds");
        expect(seen).toEqual([["environment-new Renamed Mac"]]);
      }),
    );
  });

  it.effect("is not replaced by a stranger on its port, but by a new folder's server", () => {
    let hostId = "environment-mine";
    const { world, seen, follow, provide } = launch({
      hostId: () => hostId,
      answer: "environment-other",
    });
    return provide(
      Effect.gen(function* () {
        world.up = true;
        yield* follow;
        // Dropping it would delete its saved chats and the drafts typed for it.
        yield* TestClock.adjust("1 minute");
        expect(seen).toEqual([["environment-mine This Mac"]]);
        hostId = "environment-other";
        yield* TestClock.adjust("4 seconds");
        expect(seen.at(-1)).toEqual(["environment-other Renamed Mac"]);
      }),
    );
  });
});

describe("desktop and visibility wakeups", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("maps OS resume, screen unlock, and network changes to fast supervisor wakeups", () => {
    expect(mapDesktopConnectionWakeup("resume")).toBe("application-active-reconnect");
    expect(mapDesktopConnectionWakeup("unlock-screen")).toBe("application-active-probe");
    expect(mapDesktopConnectionWakeup("network-changed")).toBe("network-changed");
  });

  it("keeps the patient probe for a Mac window and reconnects a long-hidden browser tab", () => {
    expect(webVisibilityWakeup(null, 5_000, false)).toBe("application-active");
    expect(webVisibilityWakeup(1_000, 1_000 + WEB_HIDDEN_RECONNECT_AFTER_MS - 1, false)).toBe(
      "application-active",
    );
    expect(webVisibilityWakeup(1_000, 1_000 + WEB_HIDDEN_RECONNECT_AFTER_MS, false)).toBe(
      "application-active-reconnect",
    );
    // A hidden Mac window keeps its sockets; sleep and network changes come from the OS.
    expect(webVisibilityWakeup(1_000, 1_000 + 60 * 60_000, true)).toBe("application-active");
  });

  it.effect("counts the hours a laptop slept as time away from the tab", () =>
    Effect.gen(function* () {
      const listening = yield* Deferred.make<void>();
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      const addEventListener = page.addEventListener.bind(page);
      page.addEventListener = (...args: Parameters<EventTarget["addEventListener"]>) => {
        addEventListener(...args);
        Deferred.doneUnsafe(listening, Effect.void);
      };
      vi.stubGlobal("document", page);
      vi.stubGlobal("window", new EventTarget());
      // Outside Windows this clock stands still while the computer sleeps.
      vi.spyOn(performance, "now").mockReturnValue(1_000);
      const show = (visibilityState: "visible" | "hidden") => {
        page.visibilityState = visibilityState;
        page.dispatchEvent(new Event("visibilitychange"));
      };

      const wakeups = yield* Wakeups.ConnectionWakeups;
      const first = yield* wakeups.changes.pipe(Stream.runHead, Effect.forkChild);
      yield* Deferred.await(listening);
      show("hidden");
      yield* TestClock.adjust("8 hours");
      show("visible");

      expect(yield* Fiber.join(first)).toEqual(Option.some("application-active-reconnect"));
    }).pipe(Effect.provide(layerWakeups)),
  );
});
