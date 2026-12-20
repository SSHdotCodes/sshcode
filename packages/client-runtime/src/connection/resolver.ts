import type {
  AuthClientPresentationMetadata,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { appendClientConnectionParams } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  SshConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  credentialMissingError,
  environmentMismatchError,
  mapRemoteEnvironmentError,
  profileMissingError,
} from "./errors.ts";
import {
  GitHubRoutingPermissions,
  gitHubRoutingConnectionKey,
} from "./githubRoutingPermissions.ts";
import type {
  BearerConnectionTarget,
  ConnectionTarget,
  PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";
import { credentialConnectionId } from "./routes.ts";
import {
  fetchRecentRemoteEnvironmentDescriptor,
  RecentEnvironmentDescriptors,
} from "../environment/descriptor.ts";
import {
  E2eClient,
  e2ePreparedConnection,
  e2eRoute,
  plaintextChoiceHostPort,
  sessionModeConnection,
  sessionModePin,
  type RelayAddressLookup,
} from "../e2e/client.ts";
import { RelayEnvironmentDiscovery } from "../relay/discovery.ts";

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    /**
     * `plaintext` asks for the route without session mode: the retry after its encrypted
     * socket could not be made. It is granted only by the user's choice
     * (`sessionModeConnection`) and never loosens a pinned environment.
     */
    readonly prepare: (
      entry: ConnectionCatalogEntry,
      options?: { readonly plaintext?: true },
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
    /**
     * Authorizes a socket without the orchestration protocol gate, for hosts
     * too old to connect normally. Only update RPCs may run over it. That socket is not
     * encrypted, so on T3 Connect it is opened only by a choice its user already made for that
     * address (`connectWithoutEncryption`); otherwise this fails and names a direct route.
     */
    readonly prepareForUpdate: (entry: ConnectionCatalogEntry) => Effect.Effect<
      {
        readonly prepared: PreparedConnection;
        readonly descriptor: ExecutionEnvironmentDescriptor;
      },
      ConnectionAttemptError
    >;
  }
>()("@t3tools/client-runtime/connection/resolver/ConnectionResolver") {}

const isBearerProfile = Schema.is(BearerConnectionProfile);
const isSshProfile = Schema.is(SshConnectionProfile);
const isBearerCredential = Schema.is(BearerConnectionCredential);

function primarySocketUrl(
  target: PrimaryConnectionTarget,
  clientMetadata: AuthClientPresentationMetadata | undefined,
): string {
  const url = new URL(target.wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  appendClientConnectionParams(url, clientMetadata, "direct");
  return url.toString();
}

function toPreparedConnection(
  authorized: RemoteEnvironmentAuthorization.AuthorizedRemoteEnvironment,
  target: ConnectionTarget,
): PreparedConnection & { readonly skipDescriptor?: true } {
  return {
    environmentId: authorized.environmentId,
    label: authorized.label ?? target.label,
    httpBaseUrl: authorized.httpBaseUrl,
    socketUrl: authorized.socketUrl,
    ...(authorized.socketHeaders === undefined ? {} : { socketHeaders: authorized.socketHeaders }),
    httpAuthorization: authorized.httpAuthorization,
    target,
    ...(authorized.descriptor === undefined ? {} : { descriptor: authorized.descriptor }),
    ...(authorized.fromCachedRelayToken === true ? { fromCachedRelayToken: true as const } : {}),
    ...(authorized.skipDescriptor === true ? { skipDescriptor: true as const } : {}),
  };
}

const makePrimaryBroker = Effect.fn("clientRuntime.connection.broker.makePrimary")(function* () {
  const auth = yield* ClientCapabilities.PrimaryEnvironmentAuth;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.primary")(function* (
    target: PrimaryConnectionTarget,
  ) {
    const bearerToken = yield* auth.bearerToken;
    if (Option.isNone(bearerToken)) {
      return {
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: primarySocketUrl(target, presentation.metadata),
        httpAuthorization: null,
        target,
      } satisfies PreparedConnection & { readonly skipDescriptor?: true };
    }

    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
      bearerToken: bearerToken.value,
      connectionMethod: "direct",
    });
    return toPreparedConnection(authorized, target);
  });
});

const makeBearerBroker = Effect.fn("clientRuntime.connection.broker.makeBearer")(function* () {
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.bearer")(function* (
    entry: ConnectionCatalogEntry & { readonly target: BearerConnectionTarget },
    plaintextChosen: boolean,
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isBearerProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `Connection profile ${target.connectionId} is not a bearer connection.`,
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    if (profile.authorization === "t3-connect") {
      const authorized = yield* remote.authorizeDpop({
        expectedEnvironmentId: target.environmentId,
        directEndpoint: { httpBaseUrl: profile.httpBaseUrl, wsBaseUrl: profile.wsBaseUrl },
        ...(plaintextChosen ? { plaintextChosen } : {}),
      });
      return toPreparedConnection(authorized, target);
    }
    // A learned route borrows the credential of the route it was learned from.
    const credential = yield* credentials.get(credentialConnectionId(target.connectionId)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(credentialMissingError(target.connectionId)),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (!isBearerCredential(credential)) {
      return yield* credentialMissingError(target.connectionId);
    }
    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: profile.httpBaseUrl,
      wsBaseUrl: profile.wsBaseUrl,
      bearerToken: credential.token,
      connectionMethod: "direct",
    });
    return toPreparedConnection(authorized, target);
  });
});

const makeRelayBroker = Effect.fn("clientRuntime.connection.broker.makeRelay")(function* () {
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fnUntraced(
    function* (target: RelayConnectionTarget, plaintextChosen: boolean) {
      const authorized = yield* remote.authorizeDpop({
        expectedEnvironmentId: target.environmentId,
        ...(plaintextChosen ? { plaintextChosen } : {}),
      });
      return toPreparedConnection(authorized, target);
    },
    Effect.withSpan("clientRuntime.connection.broker.relay"),
    withRelayClientTracing,
  );
});

const makeSshBroker = Effect.fn("clientRuntime.connection.broker.makeSsh")(function* () {
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.ssh")(function* (
    entry: ConnectionCatalogEntry & { readonly target: SshConnectionTarget },
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isSshProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `Connection profile ${target.connectionId} is not an SSH connection.`,
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    const prepared = yield* ssh.prepare({
      connectionId: target.connectionId,
      expectedEnvironmentId: target.environmentId,
      target: profile.target,
    });
    const preparedProfile = new SshConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: profile.environmentId,
      label: profile.label,
      target: prepared.bootstrap.target,
    });
    if (
      gitHubRoutingConnectionKey(entry) !==
      gitHubRoutingConnectionKey({ ...entry, profile: Option.some(preparedProfile) })
    ) {
      const permissions = yield* GitHubRoutingPermissions;
      yield* permissions.forget(target.environmentId);
    }
    yield* profiles.put(preparedProfile);
    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: prepared.bootstrap.httpBaseUrl,
      wsBaseUrl: prepared.bootstrap.wsBaseUrl,
      bearerToken: prepared.bearerToken,
      connectionMethod: "ssh",
    });
    return toPreparedConnection(authorized, target);
  });
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const primary = yield* makePrimaryBroker();
  const bearer = yield* makeBearerBroker();
  const relay = yield* makeRelayBroker();
  const ssh = yield* makeSshBroker();
  const httpClient = yield* HttpClient.HttpClient;
  const recentDescriptors = yield* Effect.serviceOption(RecentEnvironmentDescriptors);
  const e2e = yield* Effect.serviceOption(E2eClient);
  // Session mode's login is proved per handshake by the key that authorized the route.
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  // A pinned T3 Connect route takes its address from the list discovery already fetched.
  const discovery = yield* Effect.serviceOption(RelayEnvironmentDiscovery);
  const relayAddress: RelayAddressLookup | undefined = Option.isNone(discovery)
    ? undefined
    : (environmentId) =>
        SubscriptionRef.get(discovery.value.state).pipe(
          Effect.map((state) => {
            const listed = state.environments.get(environmentId)?.environment;
            return listed?.environmentId === environmentId
              ? listed.endpoint.httpBaseUrl
              : undefined;
          }),
        );

  const authorizeTarget = Effect.fn("clientRuntime.connection.broker.authorizeTarget")(function* (
    entry: ConnectionCatalogEntry,
    plaintextChosen = false,
  ) {
    const target: ConnectionTarget = entry.target;
    if (
      target._tag === "RelayConnectionTarget" &&
      Option.isSome(e2e) &&
      e2e.value.platform.primitives === undefined
    ) {
      // T3 Connect has no unencrypted form, and this client cannot run the handshake: a
      // browser without site storage or outside a secure context. Nothing goes to the relay.
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail:
          e2e.value.platform.client.surface === "mobile"
            ? `This app can't make encrypted connections, which ${target.label} needs over T3 Connect. Update the app, or use a direct (LAN or Tailscale) connection.`
            : `This browser can't make encrypted connections, which ${target.label} needs over T3 Connect. Open it in a browser window that keeps site data, or use a direct (LAN or Tailscale) connection.`,
      });
    }
    if ((yield* e2eRoute(e2e, entry, relayAddress)).kind === "encrypted") {
      // The updater for outdated hosts speaks plaintext; a pinned environment never gets it.
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        detail: `${target.label} uses end-to-end encryption; update it on the Mac.`,
      });
    }
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    return yield* (() => {
      switch (target._tag) {
        case "PrimaryConnectionTarget":
          return primary(target);
        case "BearerConnectionTarget":
          return bearer({ ...entry, target }, plaintextChosen);
        case "RelayConnectionTarget":
          return relay(target, plaintextChosen);
        case "SshConnectionTarget":
          return ssh({ ...entry, target });
      }
    })();
  });

  const authorize = Effect.fn("clientRuntime.connection.broker.authorize")(function* (
    entry: ConnectionCatalogEntry,
    plaintextChosen = false,
  ) {
    const { skipDescriptor: _skip, ...prepared } = yield* authorizeTarget(entry, plaintextChosen);
    // Authorizing a direct route has just read this descriptor, so reuse it
    // rather than spend another round trip before the socket opens.
    const descriptor =
      prepared.descriptor ??
      (yield* fetchRecentRemoteEnvironmentDescriptor(recentDescriptors, {
        httpBaseUrl: prepared.httpBaseUrl,
      }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ));
    if (descriptor.environmentId !== entry.target.environmentId) {
      return yield* environmentMismatchError({
        expected: entry.target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    return {
      prepared: { ...prepared, label: descriptor.label, descriptor } satisfies PreparedConnection,
      descriptor,
    };
  });

  /** The connection as its pin or its login prepares it, before session mode is considered. */
  const prepareWithLogin = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    plaintextChosen: boolean,
  ) {
    const route = yield* e2eRoute(e2e, entry, relayAddress);
    if (route.kind === "encrypted" && Option.isSome(e2e)) {
      // Nothing goes to the address but the encrypted socket: no descriptor, no credential (§13.1).
      if (!e2e.value.sessions.connecting(entry.target.environmentId)) {
        // Labels are lowercased ids (as on the server); a second id with the same one is refused.
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: `${entry.target.label} has the same encrypted address as another Mac on this device.`,
        });
      }
      return e2ePreparedConnection(entry, route.address);
    }
    const resolved = yield* authorizeTarget(entry, plaintextChosen);
    const { skipDescriptor, ...prepared } = resolved;
    if (skipDescriptor === true && prepared.descriptor === undefined) {
      return {
        ...prepared,
        socketUrl: appendOrchestrationProtocol(prepared.socketUrl),
      } satisfies PreparedConnection;
    }
    const descriptor =
      prepared.descriptor ??
      (yield* fetchRecentRemoteEnvironmentDescriptor(recentDescriptors, {
        httpBaseUrl: prepared.httpBaseUrl,
      }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ));
    if (descriptor.environmentId !== entry.target.environmentId) {
      return yield* environmentMismatchError({
        expected: entry.target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) {
      return yield* compatibilityError;
    }
    return {
      ...prepared,
      label: descriptor.label,
      descriptor,
      socketUrl: appendOrchestrationProtocol(prepared.socketUrl),
    } satisfies PreparedConnection;
  });

  const prepare = Effect.fn("clientRuntime.connection.broker.prepare")(function* (
    entry: ConnectionCatalogEntry,
    options?: { readonly plaintext?: true },
  ) {
    if (Option.isNone(e2e)) return yield* prepareWithLogin(entry, false);
    // Read first: a login for an unencrypted socket the user chose has to say so when it is made.
    const pin = yield* sessionModePin(e2e.value, entry);
    const plain = yield* prepareWithLogin(entry, pin.chosenHostPort !== undefined);
    return yield* sessionModeConnection(
      e2e.value,
      plain,
      remote.proveSessionHandshake,
      pin,
      options?.plaintext === true,
    );
  });

  const prepareForUpdate = Effect.fnUntraced(function* (entry: ConnectionCatalogEntry) {
    if (Option.isNone(e2e)) return yield* authorize(entry);
    const pin = yield* sessionModePin(e2e.value, entry);
    const authorized = yield* authorize(entry, pin.chosenHostPort !== undefined);
    // A direct route stays the updater's way in: an outdated host cannot run today's encrypted
    // socket on any route, and only T3 Connect has a third party in between.
    if (pin.route !== "relay") return authorized;
    const address = authorized.prepared.httpBaseUrl;
    // Only a choice the user already made for this address opens the updater's plaintext
    // socket. It is not offered here: no screen asks, and the update has another way.
    if (
      pin.chosenHostPort === undefined ||
      pin.chosenHostPort !== plaintextChoiceHostPort(address)
    ) {
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        detail: `${authorized.descriptor.label} connects encrypted over T3 Connect, and its updater can't. Update it on the Mac, or add a direct (LAN or Tailscale) connection and update over that.`,
      });
    }
    return {
      ...authorized,
      prepared: { ...authorized.prepared, plaintextChosen: true as const },
    };
  });

  return ConnectionResolver.of({ prepare, prepareForUpdate });
});

export const layer = Layer.effect(ConnectionResolver, make);
