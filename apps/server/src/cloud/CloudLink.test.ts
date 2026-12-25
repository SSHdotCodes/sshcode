// @effect-diagnostics-next-line nodeBuiltinImport:off -- Signs a test-only relay mint request.
import * as NodeCrypto from "node:crypto";

import { AuthRelayWriteScope, EnvironmentHttpApi, EnvironmentId } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpServer, HttpServerRequest } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ConnectHttp from "./http.ts";
import * as OwnerSession from "../auth/OwnerSession.ts";
import * as TrustedOwnerKeys from "../auth/TrustedOwnerKeys.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as E2eRequire from "../e2e/E2eRequire.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

const encode = (value: string) => new TextEncoder().encode(value);

/** A linked environment whose secret store can refuse writes, and the relay calls it made. */
const withService = <A, E>(
  options: {
    readonly allowSigning?: boolean;
    /** End-to-end require state; off unless a test says otherwise. */
    readonly requireState?: "on" | "off" | "locked";
    readonly requirePolicy?: E2eRequire.RequirePolicy;
    readonly createPairingLink?: EnvironmentAuth.EnvironmentAuth["Service"]["createPairingLink"];
    readonly failHoldWrite?: boolean;
    readonly failActivityWrite?: boolean;
    readonly relayFails?: boolean;
    readonly failActivityRead?: boolean;
    readonly failHoldRead?: boolean;
    /** The first relay call reports itself, then waits for this before answering. */
    readonly holdFirstRelayCall?: {
      readonly started: () => void;
      readonly released: Promise<void>;
    };
    readonly confinementStatus?: {
      readonly confined: boolean;
      readonly fallback: boolean;
      readonly selfTestPassed: boolean | null;
      readonly selfTestCheckedAt: string | null;
      readonly reason?: string;
    } | null;
  },
  body: (input: {
    readonly linkProof: CloudLink.CloudLink["Service"]["linkProof"];
    readonly service: CloudLink.CloudLink["Service"];
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly linkState: CloudLink.CloudLink["Service"]["linkState"];
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly stored: Map<string, Uint8Array>;
    readonly relayCalls: Array<boolean>;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [RELAY_URL_SECRET, encode("https://relay.test")],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
      [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
      [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
    ]);
    const relayCalls: Array<boolean> = [];
    const fetch: typeof globalThis.fetch = Object.assign(
      (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { holdWebhooksWhileOffline: boolean };
        relayCalls.push(payload.holdWebhooksWhileOffline);
        if (relayCalls.length === 1 && options.holdFirstRelayCall) {
          options.holdFirstRelayCall.started();
          return options.holdFirstRelayCall.released.then(() => Response.json(payload));
        }
        return options.relayFails
          ? Promise.resolve(new Response("unavailable", { status: 503 }))
          : Promise.resolve(Response.json(payload));
      },
      { preconnect: () => {} },
    );
    const layerDependencies = Layer.mergeAll(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) =>
          (options.failActivityRead && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          (options.failHoldRead && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStoreReadError({
                  resource: name,
                  cause: new Error("busy"),
                }),
              )
            : Effect.sync(() => Option.fromNullishOr(stored.get(name))),
        create: (name, value) =>
          options.allowSigning
            ? Effect.sync(() => void stored.set(name, value))
            : Effect.die("unexpected signing attempt"),
        set: (name, value) =>
          (options.failHoldWrite && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET) ||
          (options.failActivityWrite && name === PUBLISH_AGENT_ACTIVITY_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: new Error("read-only"),
                }),
              )
            : Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("environment-1"),
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
      }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ requestCatchUp: () => Effect.void }),
      // Saving preferences touches none of the link's other dependencies.
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        confinementStatus: Effect.succeed(options.confinementStatus ?? null),
        applyConfig: () => Effect.succeed({ status: "disabled" }),
        withLinkStateLock: (effect) => effect,
      }),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({
        requireState: Effect.succeed(options.requireState ?? "off"),
      }),
      ...(options.requirePolicy
        ? [
            Layer.succeed(E2eRequire.E2eRequire, {
              current: () => options.requirePolicy!,
              recordSession: () => Effect.void,
              recordLink: () => Effect.void,
            }),
          ]
        : []),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        ...(options.createPairingLink && { createPairingLink: options.createPairingLink }),
      }),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
      NodeServices.layer,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      return yield* body({
        linkProof: link.linkProof,
        service: link,
        mintCredential: link.mintCredential,
        linkState: link.linkState,
        preferences: { update: link.updatePreferences },
        stored,
        relayCalls,
      });
    }).pipe(
      Effect.provide(CloudLink.layer.pipe(Layer.provide(layerDependencies))),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  });

it.effect(
  "keeps a signed relay mint on the cloud subject even for an owner named desktop-bootstrap",
  () =>
    withService(
      {
        allowSigning: true,
        createPairingLink: (input) =>
          Effect.gen(function* () {
            assert.equal(input?.subject, "cloud-connect");
            assert.equal(input?.proofKeyThumbprint, "client-key");
            const now = yield* DateTime.now;
            return {
              id: "cloud-pairing-id",
              credential: "test-pairing-credential",
              scopes: input?.scopes ?? [],
              subject: "cloud-connect",
              createdAt: now,
              expiresAt: DateTime.add(now, { minutes: 2 }),
            };
          }),
      },
      ({ stored, mintCredential }) =>
        Effect.gen(function* () {
          const keys = NodeCrypto.generateKeyPairSync("ed25519", {
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
          });
          stored.set(CLOUD_LINKED_USER_ID, encode("desktop-bootstrap"));
          stored.set(CLOUD_MINT_PUBLIC_KEY, encode(keys.publicKey));
          const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
          const proof = yield* signRelayJwt({
            privateKey: keys.privateKey,
            typ: RELAY_MINT_REQUEST_TYP,
            payload: {
              iss: "https://relay.test",
              aud: "t3-env:environment-1",
              sub: "desktop-bootstrap",
              jti: "test-mint",
              iat: issuedAt,
              exp: issuedAt + 60,
              environmentId: "environment-1",
              nonce: "test-nonce",
              clientProofKeyThumbprint: "client-key",
              cnf: { jkt: "client-key" },
              scope: ["environment:connect"],
            },
          });
          const response = yield* mintCredential({ proof });
          assert.isString(response.proof);
        }),
    ),
);

it.effect(
  "under require, mintCredential issues a real grant only for a trusted phone key and returns a dummy for others",
  () => {
    const mintedKeys: Array<string | undefined> = [];
    const trustedKey = "trusted-phone-thumbprint";
    const attackerKey = "relay-attacker-thumbprint";
    return withService(
      {
        allowSigning: true,
        requireState: "on",
        requirePolicy: {
          enforced: true,
          locked: false,
          notValidBefore: null,
          sessions: new Map(),
          links: new Set(),
          guestsAllowed: false,
        },
        createPairingLink: (input) =>
          Effect.gen(function* () {
            mintedKeys.push(input?.proofKeyThumbprint);
            const now = yield* DateTime.now;
            return {
              id: "cloud-pairing-id",
              credential: "real-trusted-phone-credential",
              scopes: input?.scopes ?? [],
              subject: "cloud-connect",
              createdAt: now,
              expiresAt: DateTime.add(now, { minutes: 2 }),
            };
          }),
      },
      ({ stored, mintCredential }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-link-owner-keys-" });
          TrustedOwnerKeys.loadTrustedOwnerKeys(`${dir}/trusted-owner-keys.json`);
          assert.equal(TrustedOwnerKeys.setOwnerPhoneFromMac(trustedKey), "changed");
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              TrustedOwnerKeys.resetTrustedOwnerKeysForTest();
            }),
          );

          const keys = NodeCrypto.generateKeyPairSync("ed25519", {
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
          });
          stored.set(CLOUD_LINKED_USER_ID, encode("owner-account"));
          stored.set(CLOUD_MINT_PUBLIC_KEY, encode(keys.publicKey));
          const mintForKey = (thumbprint: string, id: string) =>
            Effect.gen(function* () {
              const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
              const proof = yield* signRelayJwt({
                privateKey: keys.privateKey,
                typ: RELAY_MINT_REQUEST_TYP,
                payload: {
                  iss: "https://relay.test",
                  aud: "t3-env:environment-1",
                  sub: "owner-account",
                  jti: `mint-${id}`,
                  iat: issuedAt,
                  exp: issuedAt + 60,
                  environmentId: "environment-1",
                  nonce: `nonce-${id}`,
                  clientProofKeyThumbprint: thumbprint,
                  cnf: { jkt: thumbprint },
                  scope: ["environment:connect"],
                },
              });
              return yield* mintCredential({ proof });
            });

          // Untrusted key gets a signed response containing a dummy credential; no pairing row is created.
          const attackerResponse = yield* mintForKey(attackerKey, "attacker");
          assert.isString(attackerResponse.proof);
          assert.deepEqual(mintedKeys, []);

          // Trusted phone key gets a real pairing link bound to its proof key.
          const trustedResponse = yield* mintForKey(trustedKey, "trusted");
          assert.isString(trustedResponse.proof);
          assert.deepEqual(mintedKeys, [trustedKey]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);

const proofRequest = {
  challenge: "test-challenge",
  relayIssuer: "https://relay.example.test",
  endpoint: {
    providerKind: "manual" as const,
    httpBaseUrl: "http://localhost:3773",
    wsBaseUrl: "ws://localhost:3773",
  },
  origin: { localHttpHost: "localhost", localHttpPort: 3773 },
};
function mockLocalHostRequest(address: string, extraHeaders: Record<string, string> = {}) {
  return HttpServerRequest.fromWeb(
    new Request("http://localhost:3773/", {
      headers: { host: "localhost:3773", ...extraHeaders },
    }),
  ).modify({ remoteAddress: Option.some(address) });
}
const asOwner = OwnerSession.withAuthenticatedSession({ desktopBootstrap: true }, "plaintext");
// Attack (§9.2 row 4, §18 E0b): the relay repoints the tunnel at the main port with
// `Host: localhost` and no forwarding headers, so the request looks direct-local, and presents a
// relay:write session it holds. Under require, signing needs the owner's own session.
it.effect.each([
  ["on", "forged direct loopback", mockLocalHostRequest("127.0.0.1")],
  ["on", "forged direct IPv6 loopback", mockLocalHostRequest("::1")],
  ["locked", "forged direct loopback", mockLocalHostRequest("127.0.0.1")],
] as const)(
  "with require %s refuses a %s link-proof request without OwnerSession",
  ([requireState, , request]) =>
    withService({ requireState }, ({ linkProof }) =>
      Effect.gen(function* () {
        const error = yield* linkProof(proofRequest, request).pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkOwnerRequiredError");
        // Ruling 4: say what is missing; never claim the request was not local.
        assert.equal(
          error.message,
          "T3 Connect is set up in the SSHCode app on that computer, or with the `sshcode connect` command there.",
        );
      }),
    ),
);
// Ruling 4: with require off, E0b does not change who can link (headless Tower, old callers).
it.effect("with require off signs a direct loopback request without OwnerSession, as before", () =>
  withService({ allowSigning: true }, ({ linkProof }) =>
    Effect.gen(function* () {
      assert.isString(yield* linkProof(proofRequest, mockLocalHostRequest("127.0.0.1")));
    }),
  ),
);
it.effect("an empty signing key file is named and never replaced by a new key", () =>
  withService({ allowSigning: true }, ({ linkProof, stored }) =>
    Effect.gen(function* () {
      stored.set("cloud-link-ed25519-key-pair", new Uint8Array());
      const error = yield* linkProof(proofRequest, mockLocalHostRequest("127.0.0.1")).pipe(
        Effect.flip,
      );
      assert.include(error.message, "key for T3 Connect is damaged");
      assert.equal(stored.get("cloud-link-ed25519-key-pair")?.length, 0);
    }),
  ),
);
it.effect.each([
  ["forwarded loopback", mockLocalHostRequest("127.0.0.1", { forwarded: "for=192.0.2.1" })],
  ["remote peer with a localhost Host header", mockLocalHostRequest("192.0.2.1")],
] as const)(
  "with require off still rejects a %s link-proof request before signing",
  ([, request]) =>
    withService({}, ({ linkProof }) =>
      Effect.gen(function* () {
        const error = yield* linkProof(proofRequest, request).pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkOriginInvalidError");
      }),
    ),
);
it.effect(
  "rejects an E2E or channel context under require even when it came from the desktop",
  () =>
    withService({ requireState: "on" }, ({ linkProof }) =>
      Effect.gen(function* () {
        for (const transport of ["e2e", "channel"] as const) {
          const error = yield* linkProof(proofRequest, mockLocalHostRequest("::1")).pipe(
            OwnerSession.withAuthenticatedSession({ desktopBootstrap: true }, transport),
            asOwner,
            Effect.flip,
          );
          assert.equal(error._tag, "CloudLinkOwnerRequiredError");
        }
      }),
    ),
);
it.effect("signs a proof for the owner's desktop session, from any address, under require", () =>
  withService({ allowSigning: true, requireState: "on" }, ({ linkProof }) =>
    Effect.gen(function* () {
      const proof = yield* linkProof(proofRequest, mockLocalHostRequest("192.0.2.1")).pipe(asOwner);
      assert.isString(proof);
    }),
  ),
);

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  ),
);

it.effect("puts the relay back when the local save fails", () =>
  withService({ failHoldWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(relayCalls, [true, false]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("leaves the relay untouched when the activity setting can't be saved", () =>
  withService({ failActivityWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(relayCalls, []);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("changes nothing when the current activity setting can't be read", () =>
  withService({ failActivityRead: true, relayFails: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "CloudLinkInternalError", operation: "read-preferences" });
      assert.deepEqual(relayCalls, []);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
    }),
  ),
);

it.effect("two overlapping updates are applied one after the other", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstAtRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const first = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => firstAtRelay);
      const second = yield* preferences
        .update({ publishAgentActivity: false, holdWebhooksWhileOffline: false })
        .pipe(Effect.forkChild);
      // Give the second update every chance to run; it must wait for the first.
      yield* Effect.yieldNow;
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      release();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  );
});

it.effect.each([{ relayFails: false }, { relayFails: true }])(
  "an unlink during an update leaves no setting behind (relay fails: $relayFails)",
  ({ relayFails }) => {
    let release!: () => void;
    let started!: () => void;
    const released = new Promise<void>((resolve, reject) => {
      release = relayFails ? () => reject(new Error("connection lost")) : resolve;
    });
    const atRelay = new Promise<void>((resolve) => {
      started = resolve;
    });
    return withService(
      { holdFirstRelayCall: { started, released } },
      ({ preferences, service, stored }) =>
        Effect.gen(function* () {
          stored.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
          const update = yield* preferences
            .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
            .pipe(Effect.exit, Effect.forkChild);
          yield* Effect.promise(() => atRelay);
          const unlinked = yield* service.unlink().pipe(Effect.forkChild);
          for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
          release();
          yield* Fiber.join(update);
          yield* Fiber.join(unlinked);
          assert.deepEqual([...stored.keys()], []);
        }),
    );
  },
);

it.effect(
  "an activity-only update after unlink fails as not linked and leaves no setting for the next account",
  () =>
    withService({}, ({ preferences, service, stored }) =>
      Effect.gen(function* () {
        yield* service.unlink();
        assert.deepEqual([...stored.keys()], []);
        const error = yield* preferences.update({ publishAgentActivity: true }).pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkNotLinkedError");
        assert.isFalse(stored.has(PUBLISH_AGENT_ACTIVITY_SECRET));
      }),
    ),
);

it.effect("changes nothing when the current hold setting can't be read", () =>
  withService({ failHoldRead: true, failHoldWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      stored.set(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("true"));
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: false })
        .pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "CloudLinkInternalError", operation: "read-preferences" });
      assert.deepEqual(relayCalls, []);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
    }),
  ),
);

it.effect("an update the client walks away from still finishes", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const update = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => atRelay);
      // The interrupt is in flight before the relay answers.
      const interrupted = yield* Fiber.interrupt(update).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      release();
      yield* Fiber.join(interrupted);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  );
});

it.effect("exposes managedTunnelConfinement in linkState when present and omits it when null", () =>
  Effect.gen(function* () {
    const withoutConfinement = yield* withService({}, ({ linkState }) => linkState());
    assert.equal("managedTunnelConfinement" in withoutConfinement, false);

    const sample = {
      confined: true,
      fallback: false,
      selfTestPassed: true,
      selfTestCheckedAt: "2026-11-28T23:10:00.000Z",
    };
    const withConfinement = yield* withService({ confinementStatus: sample }, ({ linkState }) =>
      linkState(),
    );
    assert.deepEqual(withConfinement.managedTunnelConfinement, sample);
  }),
);

class ConnectTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.connect) {}

const layerLinkProofAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        desktopBootstrapToken: "desktop-bootstrap-token",
        desktopBootstrapSecret: "desktop-secret",
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-proof-http-" }))),
  ),
  Layer.provide(NodeServices.layer),
);

/**
 * `POST /api/connect/link-proof` through the real token check: the session middleware and
 * EnvironmentAuth on an in-memory database, in front of `link`.
 */
const linkProofOverHttp = (link: CloudLink.CloudLink["Service"]) =>
  Effect.gen(function* () {
    const authContext = yield* Layer.build(layerLinkProofAuth);
    const layerRoutes = HttpApiBuilder.layer(ConnectTestApi).pipe(
      Layer.provide(ConnectHttp.layer),
      Layer.provide(Layer.succeed(CloudLink.CloudLink, link)),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.provideMerge(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layerRoutes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
    const send = (host: string, token: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://${host}/api/connect/link-proof`, {
            method: "POST",
            headers: {
              host,
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(proofRequest),
          }),
        );
        return { status: response.status, body: (await response.json()) as unknown };
      });
    return { send, auth: Context.get(authContext, EnvironmentAuth.EnvironmentAuth) };
  });

// Attack (§9.2 row 4, §18 E0b) end to end: under require, the relay repoints at the main port
// with `Host: 127.0.0.1`, no forwarding headers, and a relay:write bearer it holds. The real
// token check admits the bearer; the proof is refused with the owner message. The desktop
// app's own exchanged bearer signs.
// Live clock: the web handler runs on its own runtime, so issued sessions must carry real times.
it.live(
  "link-proof over HTTP: refuses a relay:write bearer under require, signs the desktop's",
  () =>
    withService({ allowSigning: true, requireState: "on" }, ({ service }) =>
      Effect.gen(function* () {
        const { send, auth } = yield* linkProofOverHttp(service);
        const relay = yield* auth.issueSession({ scopes: [AuthRelayWriteScope] });
        const refused = yield* send("127.0.0.1:3773", relay.token);
        assert.equal(refused.status, 403, JSON.stringify(refused.body));
        assert.deepEqual(refused.body, {
          _tag: "EnvironmentHttpForbiddenError",
          message:
            "T3 Connect is set up in the SSHCode app on that computer, or with the `sshcode connect` command there.",
        });

        const now = yield* DateTime.now;
        const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
          currentDesktopBootstrapToken("desktop-secret", now.epochMilliseconds),
          undefined,
          { deviceType: "desktop", os: "macOS", browser: "SSHCode", ipAddress: "127.0.0.1" },
        );
        const signed = yield* send("localhost:3773", desktop.access_token);
        assert.equal(signed.status, 200);
      }).pipe(Effect.scoped),
    ),
);
