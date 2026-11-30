import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";

export class DesktopControl extends Context.Service<
  DesktopControl,
  {
    readonly status: Effect.Effect<string, ControlClient.ControlClientError>;
    readonly preflight: Effect.Effect<string, ControlClient.ControlClientError>;
    /** Chats with an agent working on the primary backend (`GET /local/activity`). */
    readonly localActivity: Effect.Effect<number, ControlClient.ControlClientError>;
  }
>()("@t3tools/desktop/backend/DesktopControl") {}

const decodeLocalActivity = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ working: Schema.Number })),
);

/** Control access for Electron's main process and its primary local server. */
export const layer = Layer.effect(
  DesktopControl,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const runtimeStatePaths = ["userdata", "dev"].map((directory) =>
      path.join(environment.baseDir, directory, "server-runtime.json"),
    );
    const get = (route: "/e2e/status" | "/e2e/preflight" | "/local/activity") =>
      Effect.gen(function* () {
        const primary = yield* pool.primary;
        const { activePid } = yield* primary.snapshot;
        if (Option.isNone(activePid))
          return yield* new ControlClient.ControlClientError({ stage: "discovery" });
        return yield* ControlClient.request({
          runtimeStatePaths,
          expectedPid: activePid.value,
          method: "GET",
          route,
        });
      }).pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
    return DesktopControl.of({
      status: get("/e2e/status"),
      preflight: get("/e2e/preflight"),
      localActivity: get("/local/activity").pipe(
        Effect.flatMap((body) =>
          decodeLocalActivity(body).pipe(
            Effect.map(({ working }) => working),
            Effect.mapError(() => new ControlClient.ControlClientError({ stage: "request" })),
          ),
        ),
      ),
    });
  }),
);
