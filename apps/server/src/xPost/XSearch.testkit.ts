import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as XSearch from "./XSearch.ts";

/** What the search asks of its computer, without a disk: an empty folder's name. */
export const layerXSearchHost = Layer.mergeAll(
  Layer.succeed(ServerConfig.ServerConfig, {
    stateDir: "/unused",
  } as ServerConfig.ServerConfig["Service"]),
  FileSystem.layerNoop({ makeDirectory: () => Effect.void }),
  Path.layer,
);

export const layerXSearch = XSearch.layer.pipe(Layer.provide(layerXSearchHost));
