import { Connection, ConnectionTimings } from "@t3tools/client-runtime/connection";
import { HeaderSocketValidated } from "@t3tools/client-runtime/rpc";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
  ThreadMediaHistory,
} from "@t3tools/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import type { FoundationHotModule } from "../lib/foundation-fast-refresh";
import { hotSwappableAtomRuntime } from "../lib/hot-swappable-atom-runtime";
import * as Runtime from "../lib/runtime";
import { appAtomRegistry } from "../state/atom-registry";
import * as BackgroundActivity from "./background-activity";
import { recordValidatedHeaderSocket } from "./launch-hint";
import * as ConnectionPlatform from "./platform";
import { MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS } from "./server-config-options";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));
const layerHeaderSocketValidated = Layer.succeed(HeaderSocketValidated, (input) =>
  Effect.sync(() => recordValidatedHeaderSocket(input)),
);

const layerSnapshotLoader = Layer.mergeAll(
  PullRequestDiffLoader.layer,
  BoundedThreadSnapshotLoader.layerWithOptions({ snapshotUserTurnLimit: 1 }),
  ShellSnapshotLoader.layerWithOptions({ resumeCachedSnapshot: true }),
  ThreadHistoryController.layer,
  ThreadMediaHistory.mediaLayer,
);

type ConnectionLayerSource =
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof layerHeaderSocketValidated
  | typeof BackgroundActivity.layerObserver
  | typeof BackgroundActivity.layerReporter;

const layerProvidedClientConnection = layerSnapshotLoader.pipe(
  Layer.provideMerge(
    Connection.layerWithOptions({
      ...MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
      heldCatalogs: true,
      // The iOS WebSocket cannot negotiate permessage-deflate, and cellular
      // links stall: have the server compress, and wait longer before giving up.
      messageCompression: true,
      timings: ConnectionTimings.MOBILE_CONNECTION_TIMINGS,
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      layerHeaderSocketValidated,
      BackgroundActivity.layerObserver,
    ),
  ),
);

const layerConnection = BackgroundActivity.layerReporter.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = hotSwappableAtomRuntime({
  id: "t3.mobile.connection-runtime",
  hotModule: typeof module === "undefined" ? undefined : module.hot,
  registry: appAtomRegistry,
  layer: layerConnection,
});
