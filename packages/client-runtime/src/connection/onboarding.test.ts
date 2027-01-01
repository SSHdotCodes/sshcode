import {
  AuthAdministrativeScopes,
  AuthStandardClientScopes,
  EnvironmentId,
  type AuthEnvironmentScope,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { encodeEnrollmentCode, type EnrollmentSecret } from "@t3tools/shared/e2e/enrollment";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import { fetchRemoteSessionState } from "../authorization/remote.ts";
import * as E2eClient from "../e2e/client.ts";
import {
  FAKE_ENROLLED_AT,
  FAKE_MAC_DEVICE_ID,
  fakeMac,
  fakeMacPrimitives,
  memoryTrust,
  realClock,
} from "../e2e/fakeMac.test-fixtures.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
} from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import {
  prepareBearerConnectionUpdate,
  preparePairingRegistration,
  prepareSshRegistration,
} from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes, editableRoute, routeHttpBaseUrl } from "./routes.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const layerClientPresentation = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: {
      label: "SSHCode Test",
      deviceType: "desktop",
      os: "Test OS",
    },
  }),
);

function layerPairingHttp(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  options?: {
    readonly failDescriptor?: boolean;
    readonly failExchange?: boolean;
    readonly protocolVersion?: number;
    readonly selfUpdate?: boolean;
    readonly grantScopes?: ReadonlyArray<AuthEnvironmentScope>;
  },
) {
  const grantScopes = options?.grantScopes ?? AuthStandardClientScopes;
  let sessionScopes: ReadonlyArray<string> = [];
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });

    if (url.endsWith("/.well-known/t3/environment")) {
      if (options?.failDescriptor === true) {
        return Promise.resolve(
          Response.json({ message: "descriptor unavailable" }, { status: 503 }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "environment-paired",
          label: "Paired environment",
          platform: {
            os: "linux",
            arch: "x64",
          },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: options?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: {
            repositoryIdentity: true,
            ...(options?.selfUpdate === true ? { serverSelfUpdate: "boot-service" } : {}),
          },
        }),
      );
    }

    if (url.endsWith("/oauth/token")) {
      if (options?.failExchange === true) {
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_credential",
              traceId: "trace-pairing-test",
            },
            { status: 401 },
          ),
        );
      }
      const body =
        init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body);
      const requestedScope = new URLSearchParams(body).get("scope");
      sessionScopes = requestedScope === null ? grantScopes : requestedScope.split(" ");
      if (!sessionScopes.every((scope) => grantScopes.some((granted) => granted === scope))) {
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentRequestInvalidError",
              code: "invalid_request",
              reason: "scope_not_granted",
              traceId: "pairing-scope-test",
            },
            { status: 400 },
          ),
        );
      }
      return Promise.resolve(
        Response.json({
          access_token: "bearer-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: sessionScopes.join(" "),
        }),
      );
    }

    if (url.endsWith("/api/auth/session")) {
      return Promise.resolve(
        Response.json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          scopes: sessionScopes,
          sessionMethod: "bearer-access-token",
        }),
      );
    }

    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;

  return RpcHttp.layerRemoteHttpClient(fetchFn);
}

function layerPairingOnboarding(
  options?: Parameters<typeof layerPairingHttp>[1],
  /** An E2E client given to the onboarding layer alone, as an app's runtime builds it. */
  layerE2e?: Layer.Layer<E2eClient.E2eClient>,
  calls: Array<{ readonly url: string; readonly init: RequestInit }> = [],
  credentials: ReadonlyMap<string, BearerConnectionCredential> = new Map(),
) {
  const dependencies = Layer.mergeAll(
    layerClientPresentation,
    layerPairingHttp(calls, options),
    Layer.mock(Persistence.ConnectionTargetStore)({
      list: Effect.succeed([]),
      listDisabled: Effect.succeed([]),
    }),
    Layer.mock(Persistence.ConnectionRegistrationStore)({
      register: () => Effect.void,
      setEnabled: () => Effect.void,
    }),
    Layer.mock(Persistence.EnvironmentCacheStore)({}),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({}),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({
      get: (connectionId) => Effect.succeed(Option.fromUndefinedOr(credentials.get(connectionId))),
    }),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.mock(ConnectionDriver.ConnectionDriver)({
      connect: () => Effect.never,
      invalidatePrepared: () => Effect.void,
    }),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
  );
  return (
    layerE2e === undefined ? Onboarding.layer : Layer.provide(Onboarding.layer, layerE2e)
  ).pipe(Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))));
}

const PAIRED_ENVIRONMENT_ID = EnvironmentId.make("environment-paired");
const PAIRING_INPUT = { host: "remote.example.test", pairingCode: "pairing-token" };
const PAIRED_PROFILE = new BearerConnectionProfile({
  connectionId: "bearer:environment-paired:https://remote.example.test",
  environmentId: PAIRED_ENVIRONMENT_ID,
  label: "Paired environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
});
const UNSUPPORTED_ERROR = new ConnectionBlockedError({
  reason: "unsupported",
  detail: "The saved server used an incompatible orchestration protocol.",
});

const registerSwitchedOffEnvironment = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const registration = new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ENVIRONMENT_ID,
      connectionId: PAIRED_PROFILE.connectionId,
      label: "Old label",
    }),
    // Keep the endpoint unchanged: registration alone must retain the stale reason.
    profile: new BearerConnectionProfile({ ...PAIRED_PROFILE, label: "Old label" }),
    credential: new BearerConnectionCredential({ token: "old-token" }),
  });
  yield* registry.register(registration);
  yield* registry.setEnabled(PAIRED_ENVIRONMENT_ID, false);
  yield* registry.setCompatibility(PAIRED_ENVIRONMENT_ID, UNSUPPORTED_ERROR);
  const entries = yield* SubscriptionRef.get(registry.entries);
  expect(entries.get(PAIRED_ENVIRONMENT_ID)).toEqual({
    target: registration.target,
    profile: Option.some(registration.profile),
    enabled: false,
    unsupportedReason: UNSUPPORTED_ERROR.message,
  });
  return entries;
});

describe("connection onboarding", () => {
  it.effect("prepares a persisted bearer registration from pairing details", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(Effect.provide(Layer.mergeAll(layerClientPresentation, layerPairingHttp(calls))));

      expect(registration).toMatchObject({
        _tag: "BearerConnectionRegistration",
        target: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired:https://remote.example.test",
        },
        profile: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired:https://remote.example.test",
          httpBaseUrl: "https://remote.example.test/",
          wsBaseUrl: "wss://remote.example.test/",
        },
        credential: {
          token: "bearer-token",
        },
      });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
        "https://remote.example.test/oauth/token",
      ]);

      const tokenRequest = calls.find((call) => call.url.endsWith("/oauth/token"));
      const tokenBody =
        tokenRequest?.init.body instanceof Uint8Array
          ? new TextDecoder().decode(tokenRequest.init.body)
          : String(tokenRequest?.init.body);
      const tokenParams = new URLSearchParams(tokenBody);
      expect(tokenParams.get("subject_token")).toBe("pairing-token");
      expect(tokenParams.has("scope")).toBe(false);
      expect(tokenParams.get("client_label")).toBe("SSHCode Test");
      expect(tokenParams.get("client_device_type")).toBe("desktop");
      expect(tokenParams.get("client_os")).toBe("Test OS");
    }),
  );

  it.effect("turns a switched-off environment back on when it is paired again", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      yield* registerSwitchedOffEnvironment;

      const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

      expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
      const entries = yield* SubscriptionRef.get(registry.entries);
      const entry = entries.get(environmentId);
      expect(entries.size).toBe(1);
      expect(entry?.enabled).toBe(true);
      expect(entry?.unsupportedReason).toBeUndefined();
      expect(entry?.profile).toEqual(Option.some(PAIRED_PROFILE));
      expect(entry?.target).toEqual(
        new BearerConnectionTarget({
          environmentId,
          connectionId: PAIRED_PROFILE.connectionId,
          label: PAIRED_PROFILE.label,
        }),
      );
    }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect(
    "re-pairs an outdated self-updatable environment so its connection can be rechecked",
    () =>
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registerSwitchedOffEnvironment;
        yield* registry.setCompatibility(
          PAIRED_ENVIRONMENT_ID,
          new ConnectionBlockedError({
            reason: "unsupported",
            detail: "The saved server needs an update.",
            serverUpdateRequired: true,
          }),
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ENVIRONMENT_ID),
        ).toMatchObject({
          enabled: false,
          serverUpdateRequired: true,
        });

        const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

        expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        expect(entry?.enabled).toBe(true);
        expect(entry?.unsupportedReason).toBeUndefined();
        expect(entry?.serverUpdateRequired).toBeUndefined();
        expect(entry?.profile).toEqual(Option.some(PAIRED_PROFILE));
      }).pipe(
        Effect.provide(
          layerPairingOnboarding({
            protocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
            selfUpdate: true,
          }),
        ),
      ),
  );

  it.effect("registers an enabled environment on first-time pairing", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      expect((yield* SubscriptionRef.get(registry.entries)).size).toBe(0);

      const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

      expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
      const entries = yield* SubscriptionRef.get(registry.entries);
      const entry = entries.get(environmentId);
      expect(entries.size).toBe(1);
      expect(entry?.enabled).toBe(true);
      expect(entry?.unsupportedReason).toBeUndefined();
      expect(entry?.profile).toEqual(Option.some(PAIRED_PROFILE));
    }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect("leaves a platform-managed environment untouched when its id is paired", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      yield* registry.registerPlatform(
        new PrimaryConnectionRegistration({
          target: new PrimaryConnectionTarget({
            environmentId: PAIRED_ENVIRONMENT_ID,
            label: "Host environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          }),
        }),
      );
      yield* registry.setCompatibility(PAIRED_ENVIRONMENT_ID, UNSUPPORTED_ERROR);
      const before = yield* SubscriptionRef.get(registry.entries);
      expect(before.get(PAIRED_ENVIRONMENT_ID)).toMatchObject({
        enabled: true,
        unsupportedReason: UNSUPPORTED_ERROR.message,
      });

      const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

      expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
      const after = yield* SubscriptionRef.get(registry.entries);
      expect(after).toEqual(before);
      expect(after.get(PAIRED_ENVIRONMENT_ID)?.unsupportedReason).toBe(UNSUPPORTED_ERROR.message);
    }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect("leaves a switched-off environment unchanged when the pairing exchange fails", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const before = yield* registerSwitchedOffEnvironment;

      const error = yield* onboarding.registerPairing(PAIRING_INPUT).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        traceId: "trace-pairing-test",
      });
      const after = yield* SubscriptionRef.get(registry.entries);
      expect(after).toEqual(before);
      expect(after.get(PAIRED_ENVIRONMENT_ID)?.enabled).toBe(false);
      expect(after.get(PAIRED_ENVIRONMENT_ID)?.unsupportedReason).toBe(UNSUPPORTED_ERROR.message);
    }).pipe(Effect.provide(layerPairingOnboarding({ failExchange: true }))),
  );

  it.effect("rejects an incompatible server without consuming the pairing credential", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerClientPresentation,
            layerPairingHttp(calls, { protocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 }),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );
  it.effect.each([
    { label: "read-only", scopes: ["orchestration:read"] },
    { label: "administrative", scopes: AuthAdministrativeScopes },
  ] as const)("preserves the $label grant when pairing a remote environment", ({ scopes }) =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const httpLayer = layerPairingHttp(calls, { grantScopes: scopes });
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(Effect.provide(Layer.mergeAll(layerClientPresentation, httpLayer)));

      const session = yield* fetchRemoteSessionState({
        httpBaseUrl: registration.profile.httpBaseUrl,
        bearerToken: registration.credential.token,
      }).pipe(Effect.provide(httpLayer));

      expect(session.authenticated).toBe(true);
      expect(session.scopes).toEqual(scopes);
    }),
  );

  it.effect("refuses to add a route that reaches a different machine, keeping the code", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
      }).pipe(
        Effect.provide(Layer.mergeAll(layerClientPresentation, layerPairingHttp(calls))),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "configuration" });
      expect(error.message).toContain("different computer");
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("pairs an outdated server so it can be updated from this client", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerClientPresentation,
            layerPairingHttp(calls, {
              protocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
              selfUpdate: true,
            }),
          ),
        ),
      );
      expect(registration.target.environmentId).toBe("environment-paired");
      expect(calls.map((call) => call.url)).toContain("https://remote.example.test/oauth/token");
    }),
  );

  it.effect("refuses an outdated server that cannot update itself", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerClientPresentation,
            layerPairingHttp(calls, { protocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1 }),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error).not.toHaveProperty("serverUpdateRequired");
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("does not consume a pairing credential when descriptor discovery fails", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];

      yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerClientPresentation,
            layerPairingHttp(calls, { failDescriptor: true }),
          ),
        ),
        Effect.flip,
      );

      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("rejects invalid pairing details before making a request", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "",
        pairingCode: "",
      }).pipe(
        Effect.provide(Layer.mergeAll(layerClientPresentation, layerPairingHttp(calls))),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "configuration",
        message: "Enter the address of the computer.",
      });
      expect(calls).toEqual([]);
    }),
  );

  it.effect("updates bearer metadata while preserving the credential and identity", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-paired");
      const registration = yield* prepareBearerConnectionUpdate({
        input: {
          environmentId,
          label: "  Renamed environment  ",
          httpBaseUrl: "http://100.65.180.100:3773/path",
        },
        entry: Option.some({
          target: new BearerConnectionTarget({
            environmentId,
            label: "Old label",
            connectionId: "bearer:environment-paired",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:environment-paired",
              environmentId,
              label: "Old label",
              httpBaseUrl: "http://old.example.test/",
              wsBaseUrl: "ws://old.example.test/",
            }),
          ),
          enabled: true,
        }),
        credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
      });

      expect(registration).toMatchObject({
        target: {
          environmentId,
          label: "Renamed environment",
          connectionId: "bearer:environment-paired",
        },
        profile: {
          environmentId,
          label: "Renamed environment",
          httpBaseUrl: "http://100.65.180.100:3773/",
          wsBaseUrl: "ws://100.65.180.100:3773/",
        },
        credential: { token: "bearer-token" },
      });
    }),
  );

  it.effect("edits the address the user paired, not one the computer reported since", () => {
    const paired = `bearer:${PAIRED_ENVIRONMENT_ID}:http://100.65.180.100:3773`;
    const learned = `learned:${PAIRED_ENVIRONMENT_ID}:http://192.168.1.20:3773@${paired}`;
    const token = new BearerConnectionCredential({ token: "bearer-token" });
    const registration = (connectionId: string, host: string) =>
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: PAIRED_ENVIRONMENT_ID,
          connectionId,
          label: "Old label",
        }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId: PAIRED_ENVIRONMENT_ID,
          label: "Old label",
          httpBaseUrl: `http://${host}/`,
          wsBaseUrl: `ws://${host}/`,
          ...(connectionId === learned ? { learned: true, learnedOn: "trusted-session" } : {}),
        }),
        credential: token,
      });
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const entry = SubscriptionRef.get(registry.entries).pipe(
        Effect.map((entries) => entries.get(PAIRED_ENVIRONMENT_ID)!),
      );
      yield* registry.register(registration(paired, "100.65.180.100:3773"));
      // The home address goes ahead of the Tailscale one it borrows its sign-in from.
      yield* registry.register(registration(learned, "192.168.1.20:3773"));
      const form = editableRoute(yield* entry);
      expect(form && routeHttpBaseUrl(form)).toBe("http://100.65.180.100:3773/");

      yield* onboarding.updateBearer({
        environmentId: PAIRED_ENVIRONMENT_ID,
        label: "Studio",
        httpBaseUrl: "http://100.65.180.101:3773/",
      });

      const saved = yield* entry;
      expect(saved.target.label).toBe("Studio");
      expect(connectionRoutes(saved).map(routeHttpBaseUrl)).toEqual([
        "http://192.168.1.20:3773/",
        "http://100.65.180.101:3773/",
      ]);
    }).pipe(
      Effect.provide(layerPairingOnboarding(undefined, undefined, [], new Map([[paired, token]]))),
    );
  });

  it.effect("prepares an SSH registration from the provisioned platform environment", () =>
    Effect.gen(function* () {
      const target = {
        alias: "devbox",
        hostname: "devbox.example.test",
        username: "developer",
        port: 22,
      };
      const registration = yield* prepareSshRegistration({
        target,
      }).pipe(
        Effect.provideService(
          ClientCapabilities.SshEnvironmentGateway,
          ClientCapabilities.SshEnvironmentGateway.of({
            provision: () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("environment-ssh"),
                label: "Remote development box",
                bootstrap: {
                  target,
                  httpBaseUrl: "http://127.0.0.1:3201",
                  wsBaseUrl: "ws://127.0.0.1:3201",
                  pairingToken: "pairing-token",
                },
                bearerToken: "bearer-token",
              }),
            prepare: () => Effect.die("unused"),
            disconnect: () => Effect.die("unused"),
          }),
        ),
      );

      expect(registration).toMatchObject({
        _tag: "SshConnectionRegistration",
        target: {
          environmentId: "environment-ssh",
          label: "Remote development box",
          connectionId: 'ssh:environment-ssh:["devbox","devbox.example.test","developer",22]',
        },
        profile: {
          environmentId: "environment-ssh",
          label: "Remote development box",
          connectionId: 'ssh:environment-ssh:["devbox","devbox.example.test","developer",22]',
          target,
        },
      });
    }),
  );

  describe("the server key in the Mac's pairing code", () => {
    // Throwaway keys, made per run.
    const serverKey = () => generateKeyPair(fakeMacPrimitives).publicKey;
    const linkFor = (key: Uint8Array | string) =>
      `https://remote.example.test/pair#token=pairing-token&sk=${
        typeof key === "string" ? key : Base64Url.encode(key)
      }`;
    const e2eLayer = (trust: ReturnType<typeof memoryTrust>["trust"]) =>
      E2eClient.layer(
        {
          trust,
          primitives: fakeMacPrimitives,
          enrolledAt: () => FAKE_ENROLLED_AT,
          openSocket: () => {
            throw new Error("pairing opens no encrypted socket");
          },
          client: { surface: "mobile", appVersion: "test" },
          clock: realClock,
        },
        () => Promise.reject(new Error("unused")),
      );
    const pair = (
      input: Parameters<typeof preparePairingRegistration>[0],
      trust: ReturnType<typeof memoryTrust>["trust"] | undefined,
      calls: Array<{ readonly url: string; readonly init: RequestInit }> = [],
      http?: Parameters<typeof layerPairingHttp>[1],
    ) =>
      preparePairingRegistration(input).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerClientPresentation,
            layerPairingHttp(calls, http),
            trust === undefined ? Layer.empty : e2eLayer(trust),
          ),
        ),
      );
    const remembered = (trust: ReturnType<typeof memoryTrust>["trust"]) =>
      Effect.promise(() => trust.readServerKey(PAIRED_ENVIRONMENT_ID));

    it.effect("first pair: the key is remembered for the environment the code paired", () =>
      Effect.gen(function* () {
        // What closes first contact: T3 Connect's first encrypted connection to this
        // environment is checked against a key that came from the Mac's screen.
        const key = serverKey();
        const { trust } = memoryTrust();
        yield* pair({ pairingUrl: linkFor(key) }, trust);
        expect(yield* remembered(trust)).toEqual(key);
      }),
    );

    it.effect("a scanned link split into host and code keeps its key", () =>
      Effect.gen(function* () {
        const key = serverKey();
        const { trust } = memoryTrust();
        yield* pair({ ...PAIRING_INPUT, serverKey: Base64Url.encode(key) }, trust);
        expect(yield* remembered(trust)).toEqual(key);
      }),
    );

    it.effect("the key this device already remembers: pairing goes on, nothing changes", () =>
      Effect.gen(function* () {
        // A device that first met the server through T3 Connect, now checked by the Mac's code.
        const key = serverKey();
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(PAIRED_ENVIRONMENT_ID, key, FAKE_ENROLLED_AT),
        );
        const registration = yield* pair({ pairingUrl: linkFor(key) }, trust);
        expect(registration.target.environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        expect(yield* remembered(trust)).toEqual(key);
      }),
    );

    it.effect(
      "attack: a key other than the remembered one stops the pairing before the code is spent",
      () =>
        Effect.gen(function* () {
          // Attack covered: a carrier that answered this device's first T3 Connect connection
          // with its own key, now shown up by the Mac's code. Also a pairing link that tries to
          // replace the key this device trusts. Neither may change it.
          const trusted = serverKey();
          const { trust } = memoryTrust();
          yield* Effect.promise(() =>
            trust.rememberServerKey(PAIRED_ENVIRONMENT_ID, trusted, FAKE_ENROLLED_AT),
          );
          const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
          const error = yield* Effect.flip(
            pair({ pairingUrl: linkFor(serverKey()) }, trust, calls),
          );
          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "configuration",
            detail:
              "The code from Paired environment names a different encryption key than this device remembers for it. If Paired environment was reset on purpose, remove this computer from this device, then add it again.",
          });
          expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
            "/.well-known/t3/environment",
          ]);
          expect(yield* remembered(trust)).toEqual(trusted);
        }),
    );

    it.effect("a code the server refuses remembers nothing", () =>
      Effect.gen(function* () {
        const { trust } = memoryTrust();
        yield* Effect.flip(
          pair({ pairingUrl: linkFor(serverKey()) }, trust, [], { failExchange: true }),
        );
        expect(yield* remembered(trust)).toBeUndefined();
      }),
    );

    it.effect("attack: a damaged key fails the link before anything is sent", () =>
      Effect.gen(function* () {
        const { trust } = memoryTrust();
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const error = yield* Effect.flip(
          pair({ pairingUrl: linkFor(Base64Url.encode(serverKey()).slice(2)) }, trust, calls),
        );
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(calls).toEqual([]);
        expect(yield* remembered(trust)).toBeUndefined();
      }),
    );

    it.effect("attack: an unusable key fails the link before the code is spent", () =>
      Effect.gen(function* () {
        // A well-formed all-zero key could never be remembered: pairing with it would spend
        // the code and then trust whoever answers first.
        const { trust } = memoryTrust();
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const error = yield* Effect.flip(
          pair({ pairingUrl: linkFor("A".repeat(43)) }, trust, calls),
        );
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(calls).toEqual([]);
        expect(yield* remembered(trust)).toBeUndefined();
      }),
    );

    it.effect("through the onboarding layer: the key is remembered and the environment saved", () =>
      Effect.gen(function* () {
        // The E2E client reaches the onboarding service when its layer is built; the caller's
        // context does not carry it.
        const key = serverKey();
        const { trust } = memoryTrust();
        const environmentId = yield* Effect.gen(function* () {
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          return yield* onboarding.registerPairing({ pairingUrl: linkFor(key) });
        }).pipe(Effect.provide(layerPairingOnboarding(undefined, e2eLayer(trust))));
        expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        expect(yield* remembered(trust)).toEqual(key);
      }),
    );

    it.effect("a key this device cannot save fails the pairing and says what to do", () =>
      Effect.gen(function* () {
        // A Keychain or IndexedDB write that fails must not leave the environment saved and
        // unpinned: its first T3 Connect connection would trust whoever answers.
        const { trust } = memoryTrust();
        const failing = {
          ...trust,
          rememberServerKey: () => Promise.reject(new Error("The store is unavailable.")),
        };
        const { registered, error } = yield* Effect.gen(function* () {
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const error = yield* Effect.flip(
            onboarding.registerPairing({ pairingUrl: linkFor(serverKey()) }),
          );
          const registered = (yield* SubscriptionRef.get(registry.entries)).has(
            PAIRED_ENVIRONMENT_ID,
          );
          return { registered, error };
        }).pipe(Effect.provide(layerPairingOnboarding(undefined, e2eLayer(failing))));
        expect(error).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "configuration",
          detail:
            "This device couldn't save Paired environment's encryption key, so Paired environment wasn't added. The pairing code is used up: show a new code on Paired environment and try again.",
        });
        expect(registered).toBe(false);
      }),
    );

    it.effect("older links and clients without encryption pair exactly as before", () =>
      Effect.gen(function* () {
        const { trust } = memoryTrust();
        yield* pair({ pairingUrl: "https://remote.example.test/pair#token=pairing-token" }, trust);
        expect(yield* remembered(trust)).toBeUndefined();
        // No E2E client at all: the key is read and has nothing to be checked with.
        const registration = yield* pair({ pairingUrl: linkFor(serverKey()) }, undefined);
        expect(registration.target.environmentId).toBe(PAIRED_ENVIRONMENT_ID);
      }),
    );
  });

  describe("registerE2e (T3E2E1 QR and typed-code enrollment)", () => {
    const CLOUD_ENV_ID = EnvironmentId.make("cloud-e2e-machine");
    const CLOUD_URL = "https://cloud.e2e-test.invalid";

    function encodeQrPayload(
      environmentId: string,
      serverPublicKey: Uint8Array,
      tokenBytes: Uint8Array,
    ): string {
      const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
      const idBytes = new TextEncoder().encode(environmentId);
      const raw = Uint8Array.of(
        1,
        idBytes.length,
        ...idBytes,
        ...serverPublicKey,
        ...tokenBytes,
        0,
      );
      const bits = Array.from(raw, (byte) => byte.toString(2).padStart(8, "0")).join("");
      return (
        "T3E2E1:" +
        (bits.match(/.{1,5}/g) ?? [])
          .map((chunk) => alphabet[Number.parseInt(chunk.padEnd(5, "0"), 2)])
          .join("")
      );
    }

    const futureIso = Effect.map(DateTime.now, (now) =>
      DateTime.formatIso(DateTime.addDuration(now, Duration.minutes(10))),
    );
    const pastIso = Effect.map(Clock.currentTimeMillis, (now) =>
      DateTime.formatIso(DateTime.makeUnsafe(now - 5_000)),
    );

    const e2eOnboardingLayer = (
      mac: ReturnType<typeof fakeMac>,
      trust: ReturnType<typeof memoryTrust>["trust"],
      httpCalls: Array<{ readonly url: string; readonly init: RequestInit }>,
    ) =>
      layerPairingOnboarding(
        undefined,
        E2eClient.layer(
          {
            trust,
            primitives: fakeMacPrimitives,
            enrolledAt: () => FAKE_ENROLLED_AT,
            openSocket: mac.openSocket,
            client: { surface: "desktop", appVersion: "1.0.0", codeOrigin: "t3code://app" },
            clock: realClock,
          },
          () => Promise.reject(new Error("no plaintext fetch during E2E enrollment")),
        ),
        httpCalls,
      );

    it.effect(
      "enrolls over E2E with a T3E2E1 QR payload, commits the pin, and registers without plaintext HTTP",
      () =>
        Effect.gen(function* () {
          const tokenBytes = new Uint8Array(16).fill(9);
          const secret: EnrollmentSecret = { kind: "token", bytes: tokenBytes };
          const mac = fakeMac({ environmentId: CLOUD_ENV_ID, enrollmentSecret: secret });
          const { trust } = memoryTrust();
          const httpCalls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
          const expiresAt = yield* futureIso;
          const qrPayload = encodeQrPayload(CLOUD_ENV_ID, mac.publicKey, tokenBytes);

          const result = yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
            const id = yield* onboarding.registerE2e({
              url: CLOUD_URL,
              environmentId: CLOUD_ENV_ID,
              expiresAt,
              qrPayload,
              expectedEnvironmentId: CLOUD_ENV_ID,
            });
            const entry = (yield* SubscriptionRef.get(registry.entries)).get(CLOUD_ENV_ID);
            return { id, entry };
          }).pipe(Effect.provide(e2eOnboardingLayer(mac, trust, httpCalls)));

          expect(result.id).toBe(CLOUD_ENV_ID);
          expect(result.entry?.enabled).toBe(true);
          expect(httpCalls).toEqual([]);
          const pin = yield* Effect.promise(() => trust.readPin(CLOUD_ENV_ID));
          expect(pin).toEqual({
            v: 1,
            publicKey: mac.publicKey,
            enrolledAt: FAKE_ENROLLED_AT,
            deviceId: FAKE_MAC_DEVICE_ID,
          });
          expect(mac.connections).toHaveLength(1);
          expect(mac.connections[0]!.message3()).toMatchObject({
            enroll: { kind: "desktop", label: "SSHCode Test" },
          });
          mac.close();
        }),
    );

    it.effect("enrolls with a typed enrollment code when qrPayload is absent", () =>
      Effect.gen(function* () {
        const codeBytes = new Uint8Array(10).fill(5);
        const secret: EnrollmentSecret = { kind: "code", bytes: codeBytes };
        const typedCode = encodeEnrollmentCode(codeBytes);
        const mac = fakeMac({ environmentId: CLOUD_ENV_ID, enrollmentSecret: secret });
        const { trust } = memoryTrust();
        const httpCalls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const expiresAt = yield* futureIso;

        const id = yield* Effect.gen(function* () {
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          return yield* onboarding.registerE2e({
            url: CLOUD_URL,
            environmentId: CLOUD_ENV_ID,
            expiresAt,
            typedCode,
            expectedEnvironmentId: CLOUD_ENV_ID,
          });
        }).pipe(Effect.provide(e2eOnboardingLayer(mac, trust, httpCalls)));

        expect(id).toBe(CLOUD_ENV_ID);
        expect(httpCalls).toEqual([]);
        const pin = yield* Effect.promise(() => trust.readPin(CLOUD_ENV_ID));
        expect(pin?.publicKey).toEqual(mac.publicKey);
        mac.close();
      }),
    );

    it.effect(
      "reuses an existing matching pin via mode-1 reconnect on warm re-pair, and re-enrolls when revoked or redeployed",
      () =>
        Effect.gen(function* () {
          const tokenBytes = new Uint8Array(16).fill(11);
          const secret: EnrollmentSecret = { kind: "token", bytes: tokenBytes };
          // 1. Warm re-pair: fakeMac has NO enrollmentSecret configured, so a mode-2 attempt would
          //    fail, proving registerE2e verifies the existing pin over mode 1 instead.
          const warmMac = fakeMac({ environmentId: CLOUD_ENV_ID });
          const { trust } = memoryTrust();
          yield* Effect.promise(() => warmMac.seedPin(trust));
          const expiresAt = yield* futureIso;
          const warmQr = encodeQrPayload(CLOUD_ENV_ID, warmMac.publicKey, tokenBytes);

          const warmId = yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            return yield* onboarding.registerE2e({
              url: CLOUD_URL,
              environmentId: CLOUD_ENV_ID,
              expiresAt,
              qrPayload: warmQr,
              expectedEnvironmentId: CLOUD_ENV_ID,
            });
          }).pipe(Effect.provide(e2eOnboardingLayer(warmMac, trust, [])));
          expect(warmId).toBe(CLOUD_ENV_ID);
          expect(warmMac.connections).toHaveLength(1);
          expect(warmMac.connections[0]!.message3()).not.toHaveProperty("enroll");
          warmMac.close();

          // 2. Revoked pin: server refuses mode-1 reconnect with device-removed -> re-enrolls on mode 2.
          const revokedMac = fakeMac({
            environmentId: CLOUD_ENV_ID,
            refuseReconnect: "device-removed",
            enrollmentSecret: secret,
          });
          yield* Effect.promise(() => revokedMac.seedPin(trust));
          const revokedQr = encodeQrPayload(CLOUD_ENV_ID, revokedMac.publicKey, tokenBytes);
          yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            return yield* onboarding.registerE2e({
              url: CLOUD_URL,
              environmentId: CLOUD_ENV_ID,
              expiresAt,
              qrPayload: revokedQr,
            });
          }).pipe(Effect.provide(e2eOnboardingLayer(revokedMac, trust, [])));
          expect(revokedMac.connections).toHaveLength(2);
          expect(revokedMac.connections[1]!.message3()).toHaveProperty("enroll");
          revokedMac.close();

          // 3. Redeployed cloud machine (new static key): skips mode 1 and enrolls directly with new key.
          const redeployedMac = fakeMac({ environmentId: CLOUD_ENV_ID, enrollmentSecret: secret });
          const redeployedQr = encodeQrPayload(CLOUD_ENV_ID, redeployedMac.publicKey, tokenBytes);
          yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            return yield* onboarding.registerE2e({
              url: CLOUD_URL,
              environmentId: CLOUD_ENV_ID,
              expiresAt,
              qrPayload: redeployedQr,
            });
          }).pipe(Effect.provide(e2eOnboardingLayer(redeployedMac, trust, [])));
          expect(redeployedMac.connections).toHaveLength(1);
          expect(redeployedMac.connections[0]!.message3()).toHaveProperty("enroll");
          const updatedPin = yield* Effect.promise(() => trust.readPin(CLOUD_ENV_ID));
          expect(updatedPin?.publicKey).toEqual(redeployedMac.publicKey);
          redeployedMac.close();
        }),
    );

    it.effect(
      "refuses expired grants and mismatched expectedEnvironmentId before opening a socket",
      () =>
        Effect.gen(function* () {
          const tokenBytes = new Uint8Array(16).fill(13);
          const secret: EnrollmentSecret = { kind: "token", bytes: tokenBytes };
          const mac = fakeMac({ environmentId: CLOUD_ENV_ID, enrollmentSecret: secret });
          const { trust } = memoryTrust();
          const qrPayload = encodeQrPayload(CLOUD_ENV_ID, mac.publicKey, tokenBytes);
          const expiredAt = yield* pastIso;
          const validUntil = yield* futureIso;

          const expiredError = yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            return yield* Effect.flip(
              onboarding.registerE2e({
                url: CLOUD_URL,
                environmentId: CLOUD_ENV_ID,
                expiresAt: expiredAt,
                qrPayload,
              }),
            );
          }).pipe(Effect.provide(e2eOnboardingLayer(mac, trust, [])));
          expect(expiredError).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "configuration",
            detail: expect.stringContaining("expired"),
          });

          const mismatchError = yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            return yield* Effect.flip(
              onboarding.registerE2e({
                url: CLOUD_URL,
                environmentId: CLOUD_ENV_ID,
                expiresAt: validUntil,
                qrPayload,
                expectedEnvironmentId: EnvironmentId.make("different-cloud-machine"),
              }),
            );
          }).pipe(Effect.provide(e2eOnboardingLayer(mac, trust, [])));
          expect(mismatchError).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "configuration",
          });
          expect(mac.connections).toHaveLength(0);
          expect(yield* Effect.promise(() => trust.readPin(CLOUD_ENV_ID))).toBeUndefined();
          mac.close();
        }),
    );
  });
});
