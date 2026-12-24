import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { fetch } from "expo/fetch";

import { layer as layerE2eClient } from "@t3tools/client-runtime/e2e/client";
import { Persistence as ClientPersistence } from "@t3tools/client-runtime/platform";
import {
  layerRemoteHttpClient,
  ServerConfigDigestCache,
  WebSocketUpgradeHeaders,
} from "@t3tools/client-runtime/rpc";

import Constants from "expo-constants";
import { Platform } from "react-native";

import { refreshLaunchHintForEnvironment } from "../connection/launch-hint";
import { phoneNoisePrimitives } from "../e2e/nativeNoisePrimitives";
import { phoneTrustStore } from "../e2e/nativeSecureStore";
import { phoneE2ePlatform } from "../e2e/platform";
import * as Dpop from "../features/cloud/dpop";
import * as ManagedRelayLayer from "../features/cloud/managedRelayLayer";
import { resolveCloudPublicConfig } from "../features/cloud/publicConfig";
import * as Tracing from "../features/observability/tracing";
import * as NativeWebSocket from "../native/nativeWebSocket";
import { readBootSnapshotSync, updateBootSnapshot } from "../persistence/boot-snapshot";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { isProtectedDataAvailableNow, whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relay.url ?? "http://relay.invalid";
}

const layerWebSocketUpgradeHeaders = Layer.succeed(
  WebSocketUpgradeHeaders,
  NativeWebSocket.supportsUpgradeHeaders,
);
const layerBootSyncCursorStore = Layer.succeed(ClientPersistence.BootSyncCursorStore, {
  readSync: (environmentId) => readBootSnapshotSync()?.syncCursors?.[environmentId],
  save: (environmentId, patch) =>
    Effect.sync(() => {
      updateBootSnapshot({ syncCursors: { [environmentId]: patch } });
      refreshLaunchHintForEnvironment(environmentId);
    }),
});
const layerServerConfigDigestCache = Layer.succeed(ServerConfigDigestCache, {
  getSync: (environmentId) =>
    readBootSnapshotSync()?.syncCursors?.[environmentId]?.serverConfigDigest,
  set: (environmentId, digest) => {
    updateBootSnapshot({ syncCursors: { [environmentId]: { serverConfigDigest: digest } } });
    refreshLaunchHintForEnvironment(environmentId);
  },
});

// Encrypted connections: T3 Connect routes carry their login inside the encrypted socket when
// the server takes it, with nothing to set. Here and not in the connection runtime, so the
// connection layer and `environmentFetch` share one set of sessions.
const e2ePlatform = phoneE2ePlatform({
  trust: phoneTrustStore,
  primitives: phoneNoisePrimitives,
  openNativeSocket: NativeWebSocket.openE2eWireSocket,
  WebSocket,
  appVersion: Constants.expoConfig?.version,
  os: Platform.OS,
});
const layerE2e = e2ePlatform === undefined ? Layer.empty : layerE2eClient(e2ePlatform, fetch);
// Built with the E2E client in reach, so a request to an encrypted environment
// (`https://<id>.e2e.invalid`) rides that environment's session. Built without it, such a
// request goes to the phone's own network, where that address does not exist: the scope
// lookup fails and every chat on an encrypted route reads as read-only.
const layerHttpClient = layerRemoteHttpClient(fetch).pipe(Layer.provide(layerE2e));

type RuntimeLayerSource =
  | typeof layerE2e
  | ReturnType<typeof ManagedRelayLayer.layer>
  | typeof NativeWebSocket.layer
  | typeof layerWebSocketUpgradeHeaders
  | typeof layerBootSyncCursorStore
  | typeof layerServerConfigDigestCache
  | typeof Dpop.layer
  | typeof layerHttpClient
  | typeof Persistence.layer
  | typeof Tracing.layer;

const layerRuntime = Layer.mergeAll(
  layerE2e,
  ManagedRelayLayer.layer(configuredRelayUrl()),
  NativeWebSocket.layer,
  layerWebSocketUpgradeHeaders,
  layerBootSyncCursorStore,
  layerServerConfigDigestCache,
).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Tracing.layer.pipe(Layer.provide(layerHttpClient))),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process. On foreground launch,
  // check synchronously so we never yield behind UI bundle evaluation.
  Layer.provide(
    Layer.effectDiscard(
      Effect.suspend(() =>
        isProtectedDataAvailableNow() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
      ),
    ),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
