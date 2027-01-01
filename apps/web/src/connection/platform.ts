import {
  ClientCapabilities,
  PlatformConnectionSource,
  Persistence,
} from "@t3tools/client-runtime/platform";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
  Connectivity,
  mapRemoteEnvironmentError,
  OfflinePlatformRegistration,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import {
  fetchRemoteEnvironmentDescriptor,
  layerRecentEnvironmentDescriptors,
  RecentEnvironmentDescriptors,
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { failureMessage } from "@t3tools/client-runtime/errors";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { EnvironmentRpcLabel, EnvironmentRpcRequestObserver } from "@t3tools/client-runtime/rpc";
import { draftReceiptsKey } from "@t3tools/client-runtime/state/composer-sync";
import {
  AuthStandardClientScopes,
  type DesktopBridge,
  type DesktopConnectionWakeupReason,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import { APP_VERSION } from "../branding";
import { desktopTokenToConnect } from "../environments/primary/auth";
import {
  readPrimaryEnvironmentTarget,
  type PrimaryEnvironmentTarget,
} from "../environments/primary/target";
import {
  clearComposerDraftsEnvironment,
  composerDraftHasUserContent,
  useComposerDraftStore,
} from "../composerDraftStore";
import { isHostedStaticApp } from "../hostedPairing";
import { forgetChatPanels } from "../lib/forgetChatPanels";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { acknowledgeRpcRequest, trackRpcRequestSent } from "../rpc/requestLatencyState";
import {
  desktopLocalConnectionId,
  readDesktopSecondaryBootstrapsResult,
  supportsDesktopSecondaryBootstraps,
  type DesktopSecondaryBootstrapsRead,
} from "./desktopLocal";
import * as ConnectionStorage from "./storage";
import { clientPresentationMetadata } from "./clientMetadata";

let nextObservedRpcRequestId = 0;

// Chromium serializes identical GETs behind one cache entry. A second descriptor
// check must be able to pass the first one, stuck on a dead keep-alive connection.
export const connectionHttpClient = (client: HttpClient.HttpClient) =>
  HttpClient.transform(client, (send, request) =>
    request.url.endsWith("/.well-known/t3/environment")
      ? Effect.updateContext(send, (context: Context.Context<never>) =>
          Context.add(context, FetchHttpClient.RequestInit, {
            ...Context.getOrUndefined(context, FetchHttpClient.RequestInit),
            cache: "no-store",
          }),
        )
      : send,
  );

function currentNetworkStatus(): "unknown" | "offline" | "online" {
  if (typeof navigator === "undefined") {
    return "unknown";
  }
  return navigator.onLine ? "online" : "offline";
}

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(currentNetworkStatus),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const online = () => Queue.offerUnsafe(queue, "online");
        const offline = () => Queue.offerUnsafe(queue, "offline");
        window.addEventListener("online", online);
        window.addEventListener("offline", offline);
        return { online, offline };
      }),
      ({ online, offline }) =>
        Effect.sync(() => {
          window.removeEventListener("online", online);
          window.removeEventListener("offline", offline);
        }),
    ).pipe(Effect.asVoid),
  ),
});

interface NetworkInformationLike extends EventTarget {
  readonly type?: string;
}

/**
 * Wakes connections when the browser reports a different network type, such
 * as a laptop moving from Wi-Fi to a phone hotspot. `change` also fires for
 * bandwidth and latency estimates on the same network, so only a type change
 * counts. Browsers without `navigator.connection.type` rely on the periodic
 * route check instead.
 */
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const connection =
        typeof navigator === "undefined"
          ? undefined
          : (navigator as Navigator & { readonly connection?: NetworkInformationLike }).connection;
      if (connection?.type === undefined) return undefined;
      let previous = connection.type;
      const listener = () => {
        const type = connection.type;
        if (type === undefined || type === previous) return;
        previous = type;
        Queue.offerUnsafe(queue, "network-changed");
      };
      connection.addEventListener("change", listener);
      return { connection, listener };
    }),
    (subscription) =>
      Effect.sync(() =>
        subscription?.connection.removeEventListener("change", subscription.listener),
      ),
  ).pipe(Effect.asVoid),
);

/** Browsers may freeze a tab hidden this long, and its socket with it. */
export const WEB_HIDDEN_RECONNECT_AFTER_MS = 5 * 60_000;

/**
 * The wake a page becoming visible sends. A hidden Mac window keeps its sockets (the OS
 * reports sleep and network changes itself), so it gets the patient foreground probe: a
 * quick one would reconnect a busy local server every time the window comes back.
 */
export function webVisibilityWakeup(
  hiddenAtMs: number | null,
  visibleAtMs: number,
  desktopShell: boolean,
): "application-active" | "application-active-reconnect" {
  return !desktopShell &&
    hiddenAtMs !== null &&
    visibleAtMs - hiddenAtMs >= WEB_HIDDEN_RECONNECT_AFTER_MS
    ? "application-active-reconnect"
    : "application-active";
}

export function mapDesktopConnectionWakeup(
  reason: DesktopConnectionWakeupReason,
): Wakeups.ConnectionWakeup {
  switch (reason) {
    case "resume":
      return "application-active-reconnect";
    case "unlock-screen":
      return "application-active-probe";
    case "network-changed":
      return "network-changed";
  }
}

const desktopShellWakeups = Stream.callback<Wakeups.ConnectionWakeup>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof window === "undefined") return undefined;
      return window.desktopBridge?.onConnectionWakeup?.((reason) => {
        Queue.offerUnsafe(queue, mapDesktopConnectionWakeup(reason));
      });
    }),
    (unsubscribe) => Effect.sync(() => unsubscribe?.()),
  ).pipe(Effect.asVoid),
);

export const layerWakeups = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.callback<Wakeups.ConnectionWakeup>((queue) =>
        Effect.acquireRelease(
          Effect.map(Clock.Clock, (clock) => {
            // The wall clock: outside Windows, performance.now() stands still during sleep.
            let hiddenAtMs: number | null =
              document.visibilityState === "hidden" ? clock.currentTimeMillisUnsafe() : null;
            const listener = () => {
              if (document.visibilityState === "hidden") {
                hiddenAtMs ??= clock.currentTimeMillisUnsafe();
                return;
              }
              if (document.visibilityState === "visible") {
                const now = clock.currentTimeMillisUnsafe();
                Queue.offerUnsafe(
                  queue,
                  webVisibilityWakeup(
                    hiddenAtMs,
                    now,
                    typeof window.desktopBridge?.onConnectionWakeup === "function",
                  ),
                );
                hiddenAtMs = null;
              }
            };
            const focused = () => Queue.offerUnsafe(queue, "window-focus");
            document.addEventListener("visibilitychange", listener);
            window.addEventListener("focus", focused);
            return { listener, focused };
          }),
          ({ listener, focused }) =>
            Effect.sync(() => {
              document.removeEventListener("visibilitychange", listener);
              window.removeEventListener("focus", focused);
            }),
        ).pipe(Effect.asVoid),
      ),
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
      networkPathChanges,
      desktopShellWakeups,
    ],
    { concurrency: "unbounded" },
  ),
});

function clientMetadata() {
  return clientPresentationMetadata({
    appVersion: APP_VERSION,
    hosted: isHostedStaticApp(),
    identity: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    },
    desktopBridge: window.desktopBridge,
  });
}

// Only the closed password question counts: other errors can quote the remote server's log.
const SSH_PASSWORD_CANCELLED = /SSH authentication (?:was )?cancelled/;

function sshPreparationError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (SSH_PASSWORD_CANCELLED.test(message)) {
    return new ConnectionBlockedError({
      reason: "authentication",
      detail: message,
    });
  }
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not prepare the SSH computer: ${message}`,
  });
}

type DesktopSshEnvironmentBridge = Pick<
  DesktopBridge,
  "ensureSshEnvironment" | "fetchSshEnvironmentDescriptor" | "bootstrapSshBearerSession"
>;

const verifyDesktopSshEnvironment = Effect.fnUntraced(function* (
  bridge: DesktopSshEnvironmentBridge,
  httpBaseUrl: string,
  expectedEnvironmentId: EnvironmentId | undefined,
) {
  const descriptor = yield* Effect.tryPromise({
    try: () => bridge.fetchSshEnvironmentDescriptor(httpBaseUrl),
    catch: sshPreparationError,
  });
  if (expectedEnvironmentId !== undefined && descriptor.environmentId !== expectedEnvironmentId) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `That host reaches ${descriptor.label}, a different computer. Add it separately instead.`,
    });
  }
  return descriptor;
});

export const provisionDesktopSshEnvironment = Effect.fn(
  "web.connectionPlatform.ssh.provisionDesktop",
)(function* (
  bridge: DesktopSshEnvironmentBridge,
  target: DesktopSshEnvironmentTarget,
  expectedEnvironmentId?: EnvironmentId,
) {
  const bootstrap = yield* Effect.tryPromise({
    try: () =>
      bridge.ensureSshEnvironment(target, {
        issuePairingToken: true,
      }),
    catch: sshPreparationError,
  });
  const pairingToken = bootstrap.pairingToken;
  if (pairingToken === null) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: "The SSH computer did not issue a pairing credential.",
    });
  }
  const descriptor = yield* verifyDesktopSshEnvironment(
    bridge,
    bootstrap.httpBaseUrl,
    expectedEnvironmentId,
  );
  const access = yield* Effect.tryPromise({
    try: () => bridge.bootstrapSshBearerSession(bootstrap.httpBaseUrl, pairingToken),
    catch: sshPreparationError,
  });
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    bootstrap,
    bearerToken: access.access_token,
  };
});

export interface CachedSshSession {
  readonly environmentId: EnvironmentId;
  readonly bearerToken: string;
}

export function sshTargetCacheKey(target: DesktopSshEnvironmentTarget): string {
  return `${target.alias}\u0000${target.hostname}\u0000${target.username ?? ""}\u0000${target.port ?? ""}`;
}

export const prepareDesktopSshEnvironment = Effect.fn(
  "web.connectionPlatform.prepareDesktopSshEnvironment",
)(function* (
  bridge: DesktopSshEnvironmentBridge & Pick<DesktopBridge, "fetchSshSessionState">,
  target: DesktopSshEnvironmentTarget,
  cache: Map<string, CachedSshSession>,
  expectedEnvironmentId: EnvironmentId,
) {
  const key = sshTargetCacheKey(target);
  const cached = cache.get(key);
  if (
    cached?.environmentId === expectedEnvironmentId &&
    typeof bridge.fetchSshSessionState === "function"
  ) {
    // Reuse an already-minted bearer session over the ensured tunnel so
    // reconnects do not spawn a remote SSH pairing command on every drop.
    const bootstrap = yield* Effect.tryPromise({
      try: () =>
        bridge.ensureSshEnvironment(target, {
          issuePairingToken: false,
        }),
      catch: sshPreparationError,
    });
    // A surviving loopback forward can now lead to a different server.
    yield* verifyDesktopSshEnvironment(bridge, bootstrap.httpBaseUrl, expectedEnvironmentId);
    const sessionState = yield* Effect.tryPromise({
      try: () => bridge.fetchSshSessionState(bootstrap.httpBaseUrl, cached.bearerToken),
      catch: sshPreparationError,
    }).pipe(Effect.option);
    if (Option.isSome(sessionState) && sessionState.value.authenticated) {
      return {
        bootstrap,
        bearerToken: cached.bearerToken,
      };
    }
    if (cache.get(key) === cached) cache.delete(key);
  }

  const provisioned = yield* provisionDesktopSshEnvironment(bridge, target, expectedEnvironmentId);
  cache.set(key, {
    environmentId: provisioned.environmentId,
    bearerToken: provisioned.bearerToken,
  });
  return {
    bootstrap: provisioned.bootstrap,
    bearerToken: provisioned.bearerToken,
  };
});

const layerCapabilities = Layer.effectContext(
  Effect.sync(() => {
    const sshSessionCache = new Map<string, CachedSshSession>();
    const presentation = ClientCapabilities.ClientPresentation.of({
      metadata: clientMetadata(),
    });
    const cloudSession = ClientCapabilities.CloudSession.of({
      identity: Effect.sync(() =>
        Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
      ),
      clerkToken: Effect.gen(function* () {
        const session = appAtomRegistry.get(managedRelaySessionAtom);
        if (session === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: "Sign in to T3 Connect to connect this computer.",
          });
        }
        const token = yield* session.readClerkToken().pipe(
          Effect.mapError(
            (error) =>
              new ConnectionTransientError({
                reason: "network",
                detail: error.message,
                source: "cloud-session",
              }),
          ),
        );
        if (token === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: "T3 Connect is signed out. Sign in again.",
          });
        }
        return token;
      }),
    });
    const identity = ClientCapabilities.RelayDeviceIdentity.of({
      deviceId: Effect.succeedNone,
    });
    const primaryAuth = ClientCapabilities.PrimaryEnvironmentAuth.of({
      bearerToken: Effect.tryPromise({
        try: desktopTokenToConnect,
        catch: (cause) =>
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: failureMessage(cause, "The app could not sign in to this computer."),
          }),
      }).pipe(Effect.map(Option.fromNullishOr)),
    });
    const ssh = ClientCapabilities.SshEnvironmentGateway.of({
      provision: Effect.fn("web.connectionPlatform.ssh.provision")(
        function* (target, expectedEnvironmentId) {
          const bridge = window.desktopBridge;
          if (bridge === undefined) {
            return yield* new ConnectionBlockedError({
              reason: "unsupported",
              detail: "SSH connections are only available in the desktop app.",
            });
          }
          const provisioned = yield* provisionDesktopSshEnvironment(
            bridge,
            target,
            expectedEnvironmentId,
          );
          sshSessionCache.set(sshTargetCacheKey(target), {
            environmentId: provisioned.environmentId,
            bearerToken: provisioned.bearerToken,
          });
          return provisioned;
        },
      ),
      prepare: Effect.fn("web.connectionPlatform.ssh.prepare")(function* (input) {
        const bridge = window.desktopBridge;
        if (bridge === undefined) {
          return yield* new ConnectionBlockedError({
            reason: "unsupported",
            detail: "SSH connections are only available in the desktop app.",
          });
        }
        return yield* prepareDesktopSshEnvironment(
          bridge,
          input.target,
          sshSessionCache,
          input.expectedEnvironmentId,
        );
      }),
      disconnect: Effect.fn("web.connectionPlatform.ssh.disconnect")(function* (target) {
        sshSessionCache.delete(sshTargetCacheKey(target));
        const bridge = window.desktopBridge;
        if (bridge === undefined) {
          return;
        }
        yield* Effect.tryPromise({
          try: () => bridge.disconnectSshEnvironment(target),
          catch: (cause) =>
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: failureMessage(cause, "The SSH connection could not be closed. Try again."),
            }),
        });
      }),
    });

    return Context.make(ClientCapabilities.CloudSession, cloudSession).pipe(
      Context.add(ClientCapabilities.PrimaryEnvironmentAuth, primaryAuth),
      Context.add(ClientCapabilities.RelayDeviceIdentity, identity),
      Context.add(ClientCapabilities.ClientPresentation, presentation),
      Context.add(ClientCapabilities.SshEnvironmentGateway, ssh),
    );
  }),
);

const loadPrimaryConnectionRegistration = Effect.fn(
  "web.connectionPlatform.loadPrimaryConnectionRegistration",
)(function* (resolved: PrimaryEnvironmentTarget) {
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: resolved.target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  const registration = new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: resolved.target.httpBaseUrl,
      wsBaseUrl: resolved.target.wsBaseUrl,
    }),
  });
  return { registration, descriptor };
});

// Who the desktop app's own server was at the last launch. A launch shows its saved chats under
// this name at once; the server itself needs a second or more before it can say it.
const PRIMARY_IDENTITY_KEY = "t3code:desktop-primary-identity";
const PrimaryIdentity = Schema.fromJsonString(
  Schema.Struct({ environmentId: EnvironmentId, label: Schema.String }),
);

const encodePrimaryIdentity = Schema.encodeEffect(PrimaryIdentity);

const rememberPrimaryIdentity = ({ environmentId, label }: PrimaryConnectionTarget) =>
  encodePrimaryIdentity({ environmentId, label }).pipe(
    Effect.flatMap((identity) =>
      Effect.try(() => {
        if (window.desktopBridge?.getHostEnvironmentId === undefined) return;
        window.localStorage.setItem(PRIMARY_IDENTITY_KEY, identity);
      }),
    ),
    Effect.ignore,
  );

/** The ID recorded in the app's own folder, which its server answers with. Null when unknown. */
const readHostEnvironmentId = Effect.tryPromise(
  async () => (await window.desktopBridge?.getHostEnvironmentId?.()) ?? null,
).pipe(Effect.orElseSucceed(() => null));

/** The app's own server as last seen, if its folder still names the same one. */
const rememberedPrimaryRegistration = Effect.gen(function* () {
  const identity = yield* Effect.try(() => window.localStorage.getItem(PRIMARY_IDENTITY_KEY)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PrimaryIdentity)),
    Effect.option,
  );
  if (Option.isNone(identity)) return Option.none();
  if ((yield* readHostEnvironmentId) !== identity.value.environmentId) return Option.none();
  const read = readPrimaryEnvironmentTargetResult();
  if (read._tag === "Failure" || read.target?.source !== "desktop-managed") return Option.none();
  const { httpBaseUrl, wsBaseUrl } = read.target.target;
  return Option.some(
    new PrimaryConnectionRegistration({
      target: new PrimaryConnectionTarget({ ...identity.value, httpBaseUrl, wsBaseUrl }),
    }),
  );
}).pipe(Effect.withSpan("web.connectionPlatform.rememberedPrimaryRegistration"));

// A desktop-local secondary backend (e.g. a parallel WSL backend) lives on its
// own loopback origin, so — unlike the same-origin primary — it authenticates
// with a bearer token minted from the bootstrap credential the desktop issues.
const loadSecondaryConnectionRegistration = Effect.fn(
  "web.connectionPlatform.loadSecondaryConnectionRegistration",
)(function* (entry: DesktopEnvironmentBootstrap) {
  if (
    entry.httpBaseUrl === null ||
    entry.wsBaseUrl === null ||
    entry.bootstrapToken === undefined
  ) {
    return yield* new ConnectionTransientError({
      reason: "endpoint-unavailable",
      detail: `Desktop-local backend ${entry.id} is not ready yet.`,
    });
  }
  const httpBaseUrl = entry.httpBaseUrl;
  const wsBaseUrl = entry.wsBaseUrl;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError(mapRemoteEnvironmentError),
  );
  const issuedAtEpochMs = yield* Clock.currentTimeMillis;
  // The desktop seed grant is administrative so the primary window can manage
  // access; a secondary backend session only needs to operate its environment.
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl,
    credential: entry.bootstrapToken,
    scopes: AuthStandardClientScopes,
    clientMetadata: clientMetadata(),
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Keep the desktop pool's stable backend id in the connection id. The
  // descriptor environment id still scopes projects and RPC state, while the
  // backend id lets desktop-only operations (notably the WSL folder picker)
  // route back to the instance that owns the environment.
  const connectionId = desktopLocalConnectionId(entry.id);
  // Prefer the desktop's bootstrap label (it identifies the backend and distro,
  // e.g. "WSL: Ubuntu") over the generic descriptor label, so consumers can show
  // a meaningful name without recovering it from the bootstrap list later.
  const label = entry.label || descriptor.label;
  return {
    registration: new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: descriptor.environmentId,
        label,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: descriptor.environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl,
      }),
      credential: new BearerConnectionCredential({ token: access.access_token }),
    }),
    expiresAtEpochMs: secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, access.expires_in),
    refreshAtEpochMs: secondaryBearerRefreshAtEpochMs(issuedAtEpochMs, access.expires_in),
  };
});

// Slow fallback cadence for desktop bootstrap topology. Electron main pushes
// `onLocalEnvironmentBootstrapsChanged` whenever a backend starts, restarts,
// stops, or changes config, so the renderer wakes immediately on changes and
// only runs one low-frequency fallback sync IPC check every 60 seconds instead
// of blocking the renderer every 3 seconds (~29,500 sendSync calls/day -> ~1,440).
// When the primary backend is still booting (e.g. macOS early window launch),
// retry quickly so we do not stall after ECONNREFUSED.
export const PLATFORM_UNRESOLVED_RETRY_INTERVAL_MS = 3_000;
const PLATFORM_FALLBACK_POLL_INTERVAL_MS = 60_000;
const PRIMARY_DISCOVERY_RETRY_INITIAL_MS = 100;
const PRIMARY_DISCOVERY_RETRY_MAX_MS = 3_000;
const SECONDARY_BEARER_REFRESH_SKEW_MS = 5_000;

export function secondaryBearerExpiresAtEpochMs(
  issuedAtEpochMs: number,
  expiresInSeconds: number,
): number {
  return issuedAtEpochMs + Math.max(0, expiresInSeconds * 1_000);
}

export function secondaryBearerRefreshAtEpochMs(
  issuedAtEpochMs: number,
  expiresInSeconds: number,
): number {
  return Math.max(
    issuedAtEpochMs,
    secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, expiresInSeconds) -
      SECONDARY_BEARER_REFRESH_SKEW_MS,
  );
}

interface CachedPlatformRegistration {
  readonly signature: string;
  readonly registration: PlatformConnectionRegistration;
  readonly expiresAtEpochMs?: number;
  readonly refreshAtEpochMs?: number;
  /** The bootstrap token a desktop-local bearer was exchanged for. */
  readonly bootstrapToken?: string;
}

export type PrimaryEnvironmentTargetRead =
  | {
      readonly _tag: "Success";
      readonly target: PrimaryEnvironmentTarget | null;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

export function readPrimaryEnvironmentTargetResult(
  readTarget: () => PrimaryEnvironmentTarget | null = readPrimaryEnvironmentTarget,
): PrimaryEnvironmentTargetRead {
  try {
    return { _tag: "Success", target: readTarget() };
  } catch (cause) {
    return { _tag: "Failure", cause };
  }
}

export function primaryRegistrationToRetainAfterTopologyRead(
  previous: ReadonlyMap<string, CachedPlatformRegistration>,
  topologyRead: PrimaryEnvironmentTargetRead,
): CachedPlatformRegistration | undefined {
  return topologyRead._tag === "Failure" ? previous.get(PRIMARY_LOCAL_ENVIRONMENT_ID) : undefined;
}

export function canReuseCachedPlatformRegistration(
  cached: CachedPlatformRegistration,
  signature: string,
  nowEpochMs: number,
): boolean {
  return (
    cached.signature === signature &&
    (cached.refreshAtEpochMs === undefined || nowEpochMs < cached.refreshAtEpochMs)
  );
}

/**
 * Whether a backend the app still lists at the same address stays registered with its
 * cached bearer while a refresh fails. A backend whose address disappeared or changed
 * must not keep its old address or credential (another local process could bind that port).
 */
export function canRetainCachedPlatformRegistrationAfterRefreshFailure(
  cached: CachedPlatformRegistration,
  signature: string,
  nowEpochMs: number,
): boolean {
  return (
    cached.signature === signature &&
    cached.expiresAtEpochMs !== undefined &&
    nowEpochMs < cached.expiresAtEpochMs
  );
}

/** Keeps a restarting secondary backend in the catalog without its old port or bearer token. */
function offlineSecondaryCacheEntry(
  cached: CachedPlatformRegistration,
): CachedPlatformRegistration | undefined {
  if (cached.registration._tag === "OfflinePlatformRegistration") return cached;
  if (cached.registration._tag !== "BearerConnectionRegistration") return undefined;
  return {
    signature: "",
    registration: new OfflinePlatformRegistration({ target: cached.registration.target }),
  };
}

const REJECTED_BOOTSTRAP_RETRY_INITIAL_MS = 60_000;
const REJECTED_BOOTSTRAP_RETRY_MAX_MS = 30 * 60_000;

/** A bootstrap token a backend rejected, and when the poll may try it again. */
export interface RejectedSecondaryBootstrap {
  readonly signature: string;
  readonly retryAtEpochMs: number;
  readonly delayMs: number;
}

/**
 * A backend that rejected a bootstrap token will usually keep rejecting it, so
 * the poll backs off on that exact signature instead of re-presenting a dead
 * credential every few seconds. It still retries on a capped backoff: a
 * backend that restarts on the same port seeds a fresh grant for the same
 * token, and nothing in the topology says it restarted. A new token or
 * endpoint retries at once.
 */
export function isRejectedSecondaryBootstrap(
  rejected: RejectedSecondaryBootstrap | undefined,
  signature: string,
  nowEpochMs: number,
): rejected is RejectedSecondaryBootstrap {
  return (
    rejected !== undefined &&
    rejected.signature === signature &&
    nowEpochMs < rejected.retryAtEpochMs
  );
}

export function nextRejectedSecondaryBootstrap(
  previous: RejectedSecondaryBootstrap | undefined,
  signature: string,
  nowEpochMs: number,
): RejectedSecondaryBootstrap {
  const delayMs =
    previous?.signature === signature
      ? Math.min(previous.delayMs * 2, REJECTED_BOOTSTRAP_RETRY_MAX_MS)
      : REJECTED_BOOTSTRAP_RETRY_INITIAL_MS;
  return { signature, retryAtEpochMs: nowEpochMs + delayMs, delayMs };
}

export function isRejectedBootstrapCredentialError(error: ConnectionAttemptError): boolean {
  return error._tag === "ConnectionBlockedError" && error.reason === "authentication";
}

export function secondaryRegistrationsToRetainAfterTopologyRead(
  previous: ReadonlyMap<string, CachedPlatformRegistration>,
  topologyRead: DesktopSecondaryBootstrapsRead,
  nowEpochMs: number,
): ReadonlyMap<string, CachedPlatformRegistration> {
  if (topologyRead._tag === "Success") {
    return new Map();
  }
  return new Map(
    [...previous].filter(
      ([, cached]) =>
        cached.registration._tag === "OfflinePlatformRegistration" ||
        (cached.expiresAtEpochMs !== undefined && nowEpochMs < cached.expiresAtEpochMs),
    ),
  );
}

export const layerPlatformConnectionSource = Layer.effect(
  PlatformConnectionSource.PlatformConnectionSource,
  Effect.gen(function* () {
    if (isHostedStaticApp() || isLocalEnvironmentDisabled()) {
      return PlatformConnectionSource.PlatformConnectionSource.of({
        registrations: Stream.empty,
      });
    }
    const recent = yield* RecentEnvironmentDescriptors;
    const primaryCacheRef = yield* Ref.make(new Map<string, CachedPlatformRegistration>());
    const secondaryCacheRef = yield* Ref.make(new Map<string, CachedPlatformRegistration>());
    const rejectedRef = yield* Ref.make(new Map<string, RejectedSecondaryBootstrap>());
    let remembered = Option.none<PrimaryConnectionRegistration>();

    // Main-process push wakeup latch: swapped atomically so pushes arriving while
    // a discovery pass is in flight are never missed.
    let topologyWakeDeferred = yield* Deferred.make<void>();
    const wakeTopologyReaders = () => {
      const previous = topologyWakeDeferred;
      topologyWakeDeferred = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(previous, Effect.void);
    };
    const unsubscribeTopologyChanges =
      typeof window === "undefined"
        ? undefined
        : window.desktopBridge?.onLocalEnvironmentBootstrapsChanged?.(wakeTopologyReaders);
    yield* Effect.addFinalizer(() => Effect.sync(() => unsubscribeTopologyChanges?.()));

    // Replacing the remembered server deletes what this window saved for it, drafts included. So
    // while the app's folder still names it, another answer comes from a program on its port.
    const refuseStranger = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
      if (Option.isNone(remembered)) return;
      const known = remembered.value.target.environmentId;
      if (environmentId === known || (yield* readHostEnvironmentId) !== known) return;
      return yield* new ConnectionTransientError({
        reason: "endpoint-unavailable",
        detail: "Another server answers on the port of this app's own server.",
      });
    });

    // Discovery is public. Local sign-in and other backends must not gate it.
    const buildPrimaryRegistration = Effect.gen(function* () {
      const previous = yield* Ref.get(primaryCacheRef);
      const nowEpochMs = yield* Clock.currentTimeMillis;
      const next = new Map<string, CachedPlatformRegistration>();
      const registrations: Array<PlatformConnectionRegistration> = [];
      const primaryTopologyRead = readPrimaryEnvironmentTargetResult();
      let unanswered = primaryTopologyRead._tag === "Failure";
      const retainedPrimary = primaryRegistrationToRetainAfterTopologyRead(
        previous,
        primaryTopologyRead,
      );
      if (retainedPrimary !== undefined) {
        next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, retainedPrimary);
        registrations.push(retainedPrimary.registration);
      }

      if (primaryTopologyRead._tag === "Failure") {
        yield* Effect.logWarning("Could not read the primary environment topology.", {
          cause: primaryTopologyRead.cause,
        });
      } else if (primaryTopologyRead.target !== null) {
        const primaryTarget = primaryTopologyRead.target;
        const signature = `primary|${primaryTarget.target.httpBaseUrl}|${primaryTarget.target.wsBaseUrl}`;
        const cached = previous.get(PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (
          cached !== undefined &&
          canReuseCachedPlatformRegistration(cached, signature, nowEpochMs)
        ) {
          next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, cached);
          registrations.push(cached.registration);
        } else {
          const built = yield* loadPrimaryConnectionRegistration(primaryTarget).pipe(
            Effect.tap(({ descriptor }) => refuseStranger(descriptor.environmentId)),
            Effect.tapError((error) =>
              Effect.logWarning("Could not discover the primary environment.", { error }),
            ),
            Effect.option,
          );
          if (Option.isSome(built)) {
            remembered = Option.none();
            const { registration, descriptor } = built.value;
            // Share the fresh answer with the connection, never a remembered identity.
            yield* recent.remember(registration.target.httpBaseUrl, descriptor);
            yield* rememberPrimaryIdentity(registration.target);
            next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, { signature, registration });
            registrations.push(registration);
          } else {
            unanswered = true;
            // Its server starts again on another port, when a program took the old one. Leaving
            // the computer out until that answers would delete its drafts and saved chats.
            if (cached !== undefined) {
              next.set(PRIMARY_LOCAL_ENVIRONMENT_ID, cached);
              registrations.push(cached.registration);
            }
          }
        }
      }

      yield* Ref.set(primaryCacheRef, next);
      return {
        registrations: registrations as ReadonlyArray<PlatformConnectionRegistration>,
        needsFastRetry: unanswered,
      };
    }).pipe(Effect.provide(FetchHttpClient.layer));

    const buildSecondaryRegistrations = Effect.gen(function* () {
      const previous = yield* Ref.get(secondaryCacheRef);
      const nowEpochMs = yield* Clock.currentTimeMillis;
      const next = new Map<string, CachedPlatformRegistration>();
      const registrations: Array<PlatformConnectionRegistration> = [];
      const topologyRead = readDesktopSecondaryBootstrapsResult();
      for (const [id, cached] of secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        topologyRead,
        nowEpochMs,
      )) {
        next.set(id, cached);
        registrations.push(cached.registration);
      }

      let hasUnresolvedSecondary = topologyRead._tag === "Failure";
      if (topologyRead._tag === "Failure") {
        yield* Effect.logWarning("Could not read the desktop-local backend topology.", {
          cause: topologyRead.cause,
        });
      } else {
        const rejected = yield* Ref.get(rejectedRef);
        const nextRejected = new Map<string, RejectedSecondaryBootstrap>();
        for (const bootstrap of topologyRead.bootstraps) {
          // The cached bearer belongs to the endpoint, not to the bootstrap
          // token it was exchanged for: a new token must not drop a live
          // session (its removal also clears the environment's drafts). The
          // token only decides whether a rejected exchange is retried.
          const endpointSignature = `${bootstrap.httpBaseUrl}|${bootstrap.wsBaseUrl}`;
          const signature = `${endpointSignature}|${bootstrap.bootstrapToken ?? ""}`;
          const cached = previous.get(bootstrap.id);
          // A new token from the desktop means something changed (rotation, a
          // restarted backend): exchange it rather than reusing a bearer that
          // may be dead. The old bearer stays registered if that exchange fails.
          if (
            cached !== undefined &&
            cached.bootstrapToken === bootstrap.bootstrapToken &&
            canReuseCachedPlatformRegistration(cached, endpointSignature, nowEpochMs)
          ) {
            next.set(bootstrap.id, cached);
            registrations.push(cached.registration);
            continue;
          }
          const previouslyRejected = rejected.get(bootstrap.id);
          if (isRejectedSecondaryBootstrap(previouslyRejected, signature, nowEpochMs)) {
            nextRejected.set(bootstrap.id, previouslyRejected);
            // The bearer minted before the token died is still good at the same address until it
            // expires; if the address changed or disappeared, keep the computer offline instead.
            if (cached !== undefined) {
              const retained = canRetainCachedPlatformRegistrationAfterRefreshFailure(
                cached,
                endpointSignature,
                nowEpochMs,
              )
                ? cached
                : offlineSecondaryCacheEntry(cached);
              if (retained !== undefined) {
                next.set(bootstrap.id, retained);
                registrations.push(retained.registration);
              }
            }
            continue;
          }
          const built = yield* loadSecondaryConnectionRegistration(bootstrap).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Could not connect a desktop-local backend.", {
                id: bootstrap.id,
                error,
              }),
            ),
            Effect.tapError((error) =>
              isRejectedBootstrapCredentialError(error)
                ? // Back off from when the rejection arrived; the exchanges in
                  // this poll can take longer than the first backoff step.
                  Clock.currentTimeMillis.pipe(
                    Effect.map((rejectedAtEpochMs) =>
                      nextRejected.set(
                        bootstrap.id,
                        nextRejectedSecondaryBootstrap(
                          previouslyRejected,
                          signature,
                          rejectedAtEpochMs,
                        ),
                      ),
                    ),
                  )
                : Effect.void,
            ),
            Effect.option,
          );
          if (Option.isSome(built)) {
            const cacheEntry = {
              signature: endpointSignature,
              ...(bootstrap.bootstrapToken === undefined
                ? {}
                : { bootstrapToken: bootstrap.bootstrapToken }),
              ...built.value,
            };
            next.set(bootstrap.id, cacheEntry);
            registrations.push(built.value.registration);
          } else {
            if (!nextRejected.has(bootstrap.id)) {
              hasUnresolvedSecondary = true;
            }
            if (cached !== undefined) {
              const retained = canRetainCachedPlatformRegistrationAfterRefreshFailure(
                cached,
                endpointSignature,
                nowEpochMs,
              )
                ? cached
                : offlineSecondaryCacheEntry(cached);
              if (retained !== undefined) {
                next.set(bootstrap.id, retained);
                registrations.push(retained.registration);
              }
            }
          }
        }
        yield* Ref.set(rejectedRef, nextRejected);
      }

      yield* Ref.set(secondaryCacheRef, next);
      let nextSleepMs = hasUnresolvedSecondary
        ? PLATFORM_UNRESOLVED_RETRY_INTERVAL_MS
        : PLATFORM_FALLBACK_POLL_INTERVAL_MS;
      for (const cached of next.values()) {
        if (cached.refreshAtEpochMs !== undefined) {
          const untilRefreshMs = cached.refreshAtEpochMs - nowEpochMs;
          // A deadline already behind us was tried in this pass and failed (a success would
          // have replaced the entry): come back at the retry cadence, never at once, or an
          // outage turns into a blocking read ten times a second.
          nextSleepMs = Math.min(
            nextSleepMs,
            untilRefreshMs > 0
              ? Math.max(100, untilRefreshMs)
              : PLATFORM_UNRESOLVED_RETRY_INTERVAL_MS,
          );
        }
      }
      const latestRejected = yield* Ref.get(rejectedRef);
      for (const entry of latestRejected.values()) {
        nextSleepMs = Math.min(nextSleepMs, Math.max(100, entry.retryAtEpochMs - nowEpochMs));
      }
      return {
        registrations: registrations as ReadonlyArray<PlatformConnectionRegistration>,
        nextSleepMs,
      };
    }).pipe(Effect.provide(FetchHttpClient.layer));

    const waitForNextCheck = (sleepMs: number, wakeTarget: Deferred.Deferred<void>) =>
      Effect.raceFirst(Effect.sleep(Duration.millis(sleepMs)), Deferred.await(wakeTarget));

    const primaryRegistrations = Stream.paginate(
      {
        sleepMs: 0,
        retryDelayMs: PRIMARY_DISCOVERY_RETRY_INITIAL_MS,
        wakeTarget: topologyWakeDeferred,
        // Whether a pass has said what the local computer is. Until one has, a failed pass
        // emits nothing: an empty list would tell the registry nothing is saved (rule K).
        known: false,
      },
      (state) =>
        Effect.gen(function* () {
          if (state.sleepMs > 0) {
            yield* waitForNextCheck(state.sleepMs, state.wakeTarget);
          }
          const nextWake = topologyWakeDeferred;
          const result = yield* buildPrimaryRegistration;
          const known = state.known || !result.needsFastRetry;
          const nextState = result.needsFastRetry
            ? {
                sleepMs: state.retryDelayMs,
                retryDelayMs: Math.min(state.retryDelayMs * 2, PRIMARY_DISCOVERY_RETRY_MAX_MS),
                wakeTarget: nextWake,
                known,
              }
            : {
                sleepMs: PLATFORM_FALLBACK_POLL_INTERVAL_MS,
                retryDelayMs: PRIMARY_DISCOVERY_RETRY_INITIAL_MS,
                wakeTarget: nextWake,
                known,
              };
          const update = {
            source: "primary" as const,
            registrations: result.registrations,
          };
          return [known ? [update] : [], Option.some(nextState)] as const;
        }),
    );

    const rememberedPrimary = Stream.fromEffect(
      Effect.tap(rememberedPrimaryRegistration, (found) =>
        Effect.sync(() => {
          remembered = found;
        }),
      ),
    ).pipe(
      Stream.filter(Option.isSome),
      Stream.map(({ value }) => ({ source: "primary" as const, registrations: [value] })),
    );

    const secondaryRegistrations = supportsDesktopSecondaryBootstraps()
      ? Stream.paginate({ sleepMs: 0, wakeTarget: topologyWakeDeferred }, (state) =>
          Effect.gen(function* () {
            if (state.sleepMs > 0) {
              yield* waitForNextCheck(state.sleepMs, state.wakeTarget);
            }
            const nextWake = topologyWakeDeferred;
            const result = yield* buildSecondaryRegistrations;
            return [
              [{ source: "secondary", registrations: result.registrations }],
              Option.some({ sleepMs: result.nextSleepMs, wakeTarget: nextWake }),
            ] as const;
          }),
        )
      : Stream.succeed({
          source: "secondary",
          registrations: [] as ReadonlyArray<PlatformConnectionRegistration>,
        });

    const samePlatformRegistrationList = (
      left: ReadonlyArray<PlatformConnectionRegistration>,
      right: ReadonlyArray<PlatformConnectionRegistration>,
    ): boolean =>
      left.length === right.length && left.every((entry, index) => entry === right[index]);

    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: Stream.merge(
        Stream.concat(rememberedPrimary, primaryRegistrations),
        secondaryRegistrations,
      ).pipe(
        Stream.scan(
          () => new Map<string, ReadonlyArray<PlatformConnectionRegistration>>(),
          (current, update) =>
            current.has(update.source) &&
            samePlatformRegistrationList(current.get(update.source) ?? [], update.registrations)
              ? current
              : new Map(current).set(update.source, update.registrations),
        ),
        // The first emission must include the primary pass: the registry treats it as the
        // platform's computers being known (rule K's "nothing saved yet").
        Stream.filter((current) => current.has("primary")),
        Stream.changes,
        Stream.map((current) => [...current.values()].flat()),
      ),
    });
  }),
).pipe(Layer.provide(layerRecentEnvironmentDescriptors));

/** Loaded late, since it reaches the connections this file sets up. */
const forgetTexts = (
  forget: (texts: typeof import("../lib/forgetUnsentTexts")) => void,
): Effect.Effect<void> =>
  Effect.tryPromise(() => import("../lib/forgetUnsentTexts").then(forget)).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not remove unsent texts that nothing shows any more.", { error }),
    ),
  );

/** Only after the drafts are gone: until then their sync notes that they were cleared by hand. */
function forgetDraftReceipts(environmentId: EnvironmentId): void {
  try {
    window.localStorage.removeItem(draftReceiptsKey(environmentId));
  } catch {
    // Without storage there are none.
  }
}

/** Exported for tests. */
export const layerEnvironmentOwnedDataCleanup = Layer.succeed(
  Persistence.EnvironmentOwnedDataCleanup,
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: (environmentId) =>
      Effect.sync(() => {
        clearComposerDraftsEnvironment(environmentId);
        forgetDraftReceipts(environmentId);
        forgetChatPanels((key) => parseScopedThreadKey(key)?.environmentId === environmentId);
      }).pipe(
        Effect.andThen(forgetTexts((texts) => texts.forgetUnsentTextsOfComputer(environmentId))),
      ),
    forgetThreads: (environmentId, threadIds) =>
      Effect.sync(() => {
        const gone = new Set(
          threadIds.map((threadId) => scopedThreadKey(scopeThreadRef(environmentId, threadId))),
        );
        forgetChatPanels((key) => gone.has(key));
      }).pipe(
        Effect.andThen(
          forgetTexts((texts) => {
            for (const threadId of threadIds)
              texts.forgetUnsentTextsOfChat(scopeThreadRef(environmentId, threadId));
          }),
        ),
      ),
  }),
);

// The displayed names depend on this layer. Look them up only when reporting a failure.
const layerRpcLabel = Layer.succeed(EnvironmentRpcLabel, (id): Effect.Effect<string | undefined> =>
  Effect.tryPromise(async () => {
    const { displayLabelsAtom } = await import("../state/environmentLabels");
    return appAtomRegistry.get(displayLabelsAtom).get(id);
  }).pipe(Effect.catch(() => Effect.succeed(undefined))),
);

const layerRpcRequestObserver = Layer.succeed(
  EnvironmentRpcRequestObserver,
  EnvironmentRpcRequestObserver.of({
    observe: ({ environmentId, method }) =>
      Effect.sync(() => {
        nextObservedRpcRequestId += 1;
        const requestId = `${environmentId}:${nextObservedRpcRequestId}`;
        trackRpcRequestSent(requestId, method, `${method} · ${environmentId}`);
        return Effect.sync(() => {
          acknowledgeRpcRequest(requestId);
        });
      }),
  }),
);

type ConnectionPlatformLayerSource =
  | typeof ConnectionStorage.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerCapabilities
  | typeof layerPlatformConnectionSource
  | typeof layerEnvironmentOwnedDataCleanup
  | typeof layerRpcLabel
  | typeof layerRpcRequestObserver;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  ConnectionStorage.layer.pipe(
    Layer.provide(
      Layer.succeed(
        ConnectionStorage.ThreadCacheProtectedKeys,
        () =>
          new Set(
            Object.entries(useComposerDraftStore.getState().draftsByThreadKey)
              .filter(([, draft]) => composerDraftHasUserContent(draft))
              .map(([key]) => key),
          ),
      ),
    ),
  ),
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  layerEnvironmentOwnedDataCleanup,
  layerRpcLabel,
  layerRpcRequestObserver,
);
