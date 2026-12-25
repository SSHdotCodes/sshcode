import {
  type AuthClientPresentationMetadata,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  resolveOwnerE2eRoute,
  startE2eClient,
  type E2eClientOptions,
  type E2eOutcome,
} from "@t3tools/shared/e2e/client/socket";
import { ClientTrustError } from "@t3tools/shared/e2e/client/trustStore";
import {
  parseEnrollmentCode,
  parseEnrollmentQr,
  type EnrollmentQr,
  type EnrollmentSecret,
} from "@t3tools/shared/e2e/enrollment";
import { decodePairingServerKey, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import { bootstrapRemoteBearerSession } from "../authorization/remote.ts";
import { E2eClient, type E2ePlatform } from "../e2e/client.ts";
import { e2eConnectionError } from "../e2e/failures.ts";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { editableRoute, routeEntry, sshTargetKey } from "./routes.ts";

export interface PairingConnectionInput {
  /** Background renewal may replace only the saved entry which requested it. */
  readonly renewingEntry?: ConnectionCatalogEntry;
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  /** With `host` and `pairingCode`: the server key of the scanned link they came from. */
  readonly serverKey?: string;
  /**
   * Set when adding a route to a saved machine: the pairing must reach this
   * environment, or nothing is saved.
   */
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
  /** Set when adding a route to a saved machine; see `PairingConnectionInput`. */
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface E2eEnrollmentConnectionInput {
  readonly url: string;
  readonly environmentId?: EnvironmentId;
  readonly expiresAt: string;
  readonly qrPayload?: string;
  readonly typedCode?: string;
  readonly label?: string;
  /** Set when enrolling against a known machine; refuses a mismatch before dialing. */
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
}

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerE2e: (
      input: E2eEnrollmentConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
  }
>()("@t3tools/client-runtime/connection/onboarding/ConnectionOnboarding") {}

const resolvePairingTarget = Effect.fn("clientRuntime.connection.onboarding.resolvePairingTarget")(
  function* (input: PairingConnectionInput) {
    return yield* Effect.try({
      try: () => resolveRemotePairingTarget(input),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail:
            cause instanceof Error
              ? cause.message
              : "These pairing details are not valid. Copy the whole link again.",
        }),
    });
  },
);

/**
 * One bearer route per address, so pairing over Tailscale adds a route next
 * to the LAN one instead of replacing it. Pairing the same address again
 * reuses the id and replaces that route.
 */
function bearerConnectionId(environmentId: EnvironmentId, httpBaseUrl: string): string {
  return `bearer:${environmentId}:${new URL(httpBaseUrl).origin}`;
}

function differentMachineError(label: string) {
  return new ConnectionBlockedError({
    reason: "configuration",
    detail: `That address reaches ${label}, a different computer. Add it separately instead.`,
  });
}

/**
 * The server key a pairing link carries (`sk`), made by the server itself and shown on its own
 * screen, so it reaches this device without passing through T3 Connect. Checked against what
 * this device already holds for the environment before the one-time code is spent; returns the
 * step that remembers it once the pairing succeeds. The encrypted socket that carries a T3
 * Connect login, on T3 Connect or a route learned over it, then checks the server against it
 * before it sends anything (`sessionModeConnection`).
 *
 * It never replaces a key this device holds: a different one stops the pairing, and removing
 * the environment from this device is the way to accept a server whose identity was reset.
 */
const checkPairedServerKey = Effect.fn("clientRuntime.connection.onboarding.checkPairedServerKey")(
  function* (serverKey: string | undefined, environmentId: EnvironmentId, label: string) {
    if (serverKey === undefined) return Effect.void;
    const service = yield* Effect.serviceOption(E2eClient);
    const primitives = Option.isSome(service) ? service.value.platform.primitives : undefined;
    // A client that cannot run the handshake has nothing to check the key with.
    if (Option.isNone(service) || primitives === undefined) return Effect.void;
    const platform = service.value.platform;
    // Unusable keys too (a small-order point), so the code is not spent on a key that could
    // never be remembered.
    const key = yield* Effect.try({
      try: () => decodePairingServerKey(serverKey),
      catch: () =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: `This pairing code's encryption key is damaged. Show a new code on ${label}.`,
        }),
    });
    const unreadable = () =>
      new ConnectionTransientError({
        reason: "transport",
        detail: "This device's encryption keys can't be read right now.",
      });
    const [remembered, pin] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          platform.trust.readServerKey(environmentId),
          platform.trust.readPin(environmentId),
        ]),
      catch: unreadable,
    });
    const held = [remembered, pin?.publicKey].filter((known) => known !== undefined);
    if (held.some((known) => !primitives.equal(known, key))) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `The code from ${label} names a different encryption key than this device remembers for it. If ${label} was reset on purpose, remove this computer from this device, then add it again.`,
      });
    }
    if (remembered !== undefined) return Effect.void;
    return Effect.tryPromise(() =>
      platform.trust.rememberServerKey(environmentId, key, platform.enrolledAt()),
    ).pipe(
      // Never paired without it: T3 Connect's first connection would then trust whoever
      // answers. The code is spent by now, so the way on is a new one.
      Effect.tapError((error) =>
        Effect.logWarning("Could not remember the server key from a pairing code.", {
          environmentId,
          error,
        }),
      ),
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail: `This device couldn't save ${label}'s encryption key, so ${label} wasn't added. The pairing code is used up: show a new code on ${label} and try again.`,
          }),
      ),
    );
  },
);

export const preparePairingRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairingRegistration",
)(function* (input: PairingConnectionInput) {
  const target = yield* resolvePairingTarget(input);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Checked before redeeming the one-time code, so a wrong link is not spent.
  if (
    input.expectedEnvironmentId !== undefined &&
    descriptor.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* differentMachineError(descriptor.label);
  }
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  // An outdated server is still saved so it can be updated from this client.
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }
  const rememberServerKey = yield* checkPairedServerKey(
    target.serverKey,
    descriptor.environmentId,
    descriptor.label,
  );
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    clientMetadata: presentation.metadata,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Only a code the server accepted vouches for the address the key was checked against.
  yield* rememberServerKey;
  const connectionId = bearerConnectionId(descriptor.environmentId, target.httpBaseUrl);

  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({
      token: access.access_token,
    }),
  });
});

const registerPairingConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerPairingConnection",
)(function* (input: PairingConnectionInput) {
  const registration = yield* preparePairingRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  // A platform-managed environment belongs to the host, so pairing leaves it alone.
  const registered = yield* registry
    .register(registration, input.renewingEntry)
    .pipe(Effect.catchTags({ RelayAdditionRefusedError: Effect.die }));
  if (!registered || input.renewingEntry) return registration.target.environmentId;
  // Registering keeps a previous entry's switched-off flag and unsupported
  // reason, which is right for label or URL edits. A pairing is an explicit
  // request to connect, so the stale reason is cleared and the environment
  // turned on after the pair succeeded; a server that is still incompatible,
  // such as an outdated one awaiting an update, is flagged again on connect.
  yield* registry.setCompatibility(registration.target.environmentId, null);
  yield* registry
    .setEnabled(registration.target.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return registration.target.environmentId;
});

const isBearerCredential = Schema.is(BearerConnectionCredential);
const isBearerProfile = Schema.is(BearerConnectionProfile);

const updateBearerConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateBearerConnection",
)(function* (input: BearerConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  // Editing changes the environment's first saved direct route; others stay as saved.
  const route = saved === undefined ? undefined : editableRoute(saved);
  const entry = saved === undefined || route === undefined ? saved : routeEntry(saved, route);
  const credential =
    entry?.target._tag === "BearerConnectionTarget"
      ? yield* credentials.get(entry.target.connectionId)
      : Option.none();
  const registration = yield* prepareBearerConnectionUpdate({
    input,
    entry: Option.fromUndefinedOr(entry),
    credential,
  });
  // Not a T3 Connect registration, so rule K never refuses it.
  yield* registry
    .register(registration)
    .pipe(Effect.catchTags({ RelayAdditionRefusedError: Effect.die }));
});

export const prepareBearerConnectionUpdate = Effect.fn(
  "clientRuntime.connection.onboarding.prepareBearerConnectionUpdate",
)(function* (options: {
  readonly input: BearerConnectionUpdateInput;
  readonly entry: Option.Option<ConnectionCatalogEntry>;
  readonly credential: Option.Option<ConnectionCredential>;
}) {
  const entry = Option.getOrNull(options.entry);
  if (
    entry === undefined ||
    entry === null ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Only saved computers can be edited.",
    });
  }

  const credential = options.credential;
  if (Option.isNone(credential) || !isBearerCredential(credential.value)) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: "The saved sign-in for this computer is gone. Pair it again.",
    });
  }

  const label = options.input.label.trim();
  if (label === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Enter a name for the computer.",
    });
  }
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(options.input.httpBaseUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: cause instanceof Error ? cause.message : "That address is not valid.",
      }),
  });
  const connectionId = entry.target.connectionId;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.input.environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: options.input.environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    }),
    credential: credential.value,
  });
});

export const prepareSshRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareSshRegistration",
)(function* (input: SshConnectionInput) {
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const provisioned = yield* gateway.provision(input.target, input.expectedEnvironmentId);
  // One id per SSH target, so a second host or alias for the same machine
  // adds a route instead of replacing the first.
  const connectionId = `ssh:${provisioned.environmentId}:${sshTargetKey(provisioned.bootstrap.target)}`;
  const label = input.label?.trim() || provisioned.label || provisioned.bootstrap.target.alias;

  return new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: provisioned.environmentId,
      label,
      connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId,
      environmentId: provisioned.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
  });
});

const registerSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerSshConnection",
)(function* (input: SshConnectionInput) {
  const registration = yield* prepareSshRegistration(input);
  if (
    input.expectedEnvironmentId !== undefined &&
    registration.target.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* differentMachineError(registration.target.label);
  }
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  // Not a T3 Connect registration, so rule K never refuses it.
  yield* registry
    .register(registration)
    .pipe(Effect.catchTags({ RelayAdditionRefusedError: Effect.die }));
  return registration.target.environmentId;
});

function enrollmentDeviceKind(
  platformClient: E2ePlatform["client"],
  metadata: AuthClientPresentationMetadata,
): "ios" | "android" | "desktop" | "web" {
  const surface = platformClient.surface || metadata.surface;
  if (surface === "desktop") return "desktop";
  if (surface === "mobile") {
    const os = (platformClient.os ?? metadata.os ?? "").toLowerCase();
    return os === "android" ? "android" : "ios";
  }
  return "web";
}

function enrollmentDeviceLabel(metadata: AuthClientPresentationMetadata): string {
  const raw = metadata.deviceModel?.trim() || metadata.label?.trim() || "SSHCode";
  return (
    raw
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
      .trim()
      .slice(0, 160) || "SSHCode"
  );
}

const runE2eHandshake = (
  service: E2eClient["Service"],
  address: string,
  environmentId: EnvironmentId,
  enrollment?: E2eClientOptions["enrollment"],
): Effect.Effect<{ readonly opened: boolean; readonly outcome: E2eOutcome }> =>
  Effect.callback((resume) => {
    let opened = false;
    let client: ReturnType<typeof startE2eClient> | undefined;
    client = startE2eClient({
      address,
      environmentId,
      primitives: service.platform.primitives,
      trust: service.platform.trust,
      clock: service.clock,
      enrolledAt: service.platform.enrolledAt,
      openSocket: service.platform.openSocket,
      orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
      client: service.platform.client,
      ...(service.platform.textCodec ? { textCodec: service.platform.textCodec } : {}),
      ...(enrollment === undefined ? {} : { enrollment }),
      retryDelay: () => undefined,
      onEvent: (event) => {
        if (event.type === "open") {
          opened = true;
          queueMicrotask(() => client?.close());
        }
      },
    });
    void client.done.then((outcome) => {
      resume(Effect.succeed({ opened, outcome }));
    });
    return Effect.sync(() => {
      client?.close();
    });
  });

const registerE2eConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerE2eConnection",
)(function* (input: E2eEnrollmentConnectionInput) {
  let qr: EnrollmentQr | undefined;
  let codeSecret: Extract<EnrollmentSecret, { kind: "code" }> | undefined;

  return yield* Effect.gen(function* () {
    const trimmedQr = input.qrPayload?.trim() ?? "";
    const trimmedCode = input.typedCode?.trim() ?? "";
    if (trimmedQr.length > 0) {
      qr = yield* Effect.try({
        try: () => parseEnrollmentQr(trimmedQr),
        catch: () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail:
              "This QR code is not valid. Show a new one on the other computer, then scan it.",
          }),
      });
    } else if (trimmedCode.length > 0) {
      const parsed = yield* Effect.try({
        try: () => parseEnrollmentCode(trimmedCode),
        catch: () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail: "This code is not valid. Check it, or make a new one on the other computer.",
          }),
      });
      if (parsed.kind !== "code") {
        parsed.bytes.fill(0);
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: "This code is not valid. Check it, or make a new one on the other computer.",
        });
      }
      codeSecret = parsed;
    } else {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "Scan the QR code or enter the code first.",
      });
    }

    const inputEnvironmentId = input.environmentId?.trim();
    if (
      qr !== undefined &&
      inputEnvironmentId !== undefined &&
      inputEnvironmentId.length > 0 &&
      qr.environmentId !== inputEnvironmentId
    ) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "This code belongs to a different computer.",
      });
    }

    const rawEnvironmentId = qr?.environmentId ?? inputEnvironmentId ?? "";
    if (rawEnvironmentId.length === 0) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "This code does not say which computer it is for. Make a new one.",
      });
    }
    const environmentId = EnvironmentId.make(rawEnvironmentId);

    const candidateUrl =
      input.url.trim() || (qr?.hints[0] !== undefined ? `https://${qr.hints[0].host}` : "");
    const httpBaseUrl = yield* Effect.try({
      try: () => normalizeHttpBaseUrl(candidateUrl),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: cause instanceof Error ? cause.message : "That address is not valid.",
        }),
    });
    const routeKind = yield* Effect.try({
      try: () => resolveOwnerE2eRoute(httpBaseUrl).kind,
      catch: () =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: "End-to-end enrollment requires an HTTPS address.",
        }),
    });
    if (routeKind !== "encrypted") {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "End-to-end enrollment requires a non-loopback HTTPS address.",
      });
    }

    const targetLabel = input.label?.trim() || new URL(httpBaseUrl).host;
    if (
      input.expectedEnvironmentId !== undefined &&
      environmentId !== input.expectedEnvironmentId
    ) {
      return yield* differentMachineError(targetLabel);
    }

    const serviceOption = yield* Effect.serviceOption(E2eClient);
    if (Option.isNone(serviceOption) || serviceOption.value.platform.primitives === undefined) {
      return yield* e2eConnectionError(
        { state: "blocked", reason: "insecure-context" },
        targetLabel,
      )!;
    }
    const service = serviceOption.value;
    const primitives = service.platform.primitives!;

    const parsedExpiresAt = DateTime.make(input.expiresAt);
    if (Option.isNone(parsedExpiresAt)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "This code could not be read. Make a new one on the other computer.",
      });
    }
    const remainingMs =
      DateTime.toEpochMillis(parsedExpiresAt.value) - (yield* Clock.currentTimeMillis);
    if (remainingMs <= 0) {
      return yield* e2eConnectionError(
        { state: "blocked", reason: "enrollment-expired" },
        targetLabel,
      )!;
    }
    const deadline = service.clock.now() + remainingMs;

    const existingPin = yield* Effect.tryPromise({
      try: () => service.platform.trust.readPin(environmentId),
      catch: (error) =>
        error instanceof ClientTrustError && error.reason === "corrupt"
          ? null
          : new ConnectionTransientError({
              reason: "transport",
              detail: "This device's encryption keys can't be read right now.",
            }),
    }).pipe(
      Effect.catchIf(
        (error): error is null => error === null,
        () => Effect.succeed(undefined),
      ),
    );

    let alreadyEnrolled = false;
    if (
      existingPin !== undefined &&
      (qr === undefined || primitives.equal(existingPin.publicKey, qr.expectedRemoteStaticKey))
    ) {
      const check = yield* runE2eHandshake(service, httpBaseUrl, environmentId);
      if (check.opened) {
        alreadyEnrolled = true;
      } else if (
        check.outcome.state === "blocked" &&
        (check.outcome.reason === "device-unknown" ||
          check.outcome.reason === "device-removed" ||
          check.outcome.reason === "enrollment-required")
      ) {
        yield* Effect.tryPromise(() =>
          service.platform.trust.removePin(environmentId, existingPin),
        ).pipe(Effect.ignore);
      } else {
        return yield* (
          e2eConnectionError(check.outcome, targetLabel) ??
            new ConnectionTransientError({
              reason: "transport",
              detail: `The encrypted connection to ${targetLabel} was interrupted.`,
            })
        );
      }
    }

    if (!alreadyEnrolled) {
      if (service.clock.now() >= deadline) {
        return yield* e2eConnectionError(
          { state: "blocked", reason: "enrollment-expired" },
          targetLabel,
        )!;
      }
      const presentation = yield* ClientCapabilities.ClientPresentation;
      const enrollment: E2eClientOptions["enrollment"] =
        qr !== undefined
          ? {
              expiresAt: deadline,
              label: enrollmentDeviceLabel(presentation.metadata),
              kind: enrollmentDeviceKind(service.platform.client, presentation.metadata),
              secret: qr.secret,
              expectedRemoteStaticKey: qr.expectedRemoteStaticKey,
            }
          : {
              expiresAt: deadline,
              label: enrollmentDeviceLabel(presentation.metadata),
              kind: enrollmentDeviceKind(service.platform.client, presentation.metadata),
              secret: codeSecret!,
            };
      const enrolled = yield* runE2eHandshake(service, httpBaseUrl, environmentId, enrollment);
      if (!enrolled.opened) {
        return yield* (
          e2eConnectionError(enrolled.outcome, targetLabel) ??
            new ConnectionTransientError({
              reason: "transport",
              detail: `The encrypted connection to ${targetLabel} was interrupted.`,
            })
        );
      }
    }

    const connectionId = bearerConnectionId(environmentId, httpBaseUrl);
    const registration = new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId,
        label: targetLabel,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: targetLabel,
        httpBaseUrl,
        wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
      }),
      credential: new BearerConnectionCredential({ token: "" }),
    });

    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const registered = yield* registry
      .register(registration)
      .pipe(Effect.catchTags({ RelayAdditionRefusedError: Effect.die }));
    if (!registered) return environmentId;
    yield* registry.setCompatibility(environmentId, null);
    yield* registry
      .setEnabled(environmentId, true)
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
    return environmentId;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        qr?.secret.bytes.fill(0);
        qr?.expectedRemoteStaticKey.fill(0);
        codeSecret?.bytes.fill(0);
      }),
    ),
  );
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  // Captured here: the caller's context need not carry it, and without it a link's server key
  // would go unchecked and unremembered.
  const e2e = yield* Effect.serviceOption(E2eClient);

  return ConnectionOnboarding.of({
    registerPairing: (input) =>
      registerPairingConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        (effect) =>
          Option.isSome(e2e) ? Effect.provideService(effect, E2eClient, e2e.value) : effect,
      ),
    registerE2e: (input) =>
      registerE2eConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        (effect) =>
          Option.isSome(e2e) ? Effect.provideService(effect, E2eClient, e2e.value) : effect,
      ),
    registerSsh: (input) =>
      registerSshConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.SshEnvironmentGateway, ssh),
      ),
    updateBearer: (input) =>
      updateBearerConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
      ),
  });
});

export const layer = Layer.effect(ConnectionOnboarding, make);
