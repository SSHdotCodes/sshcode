import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { reportStartupFailure, StartupOver } from "./startupFailure.ts";

const report = (
  cause: Cause.Cause<unknown>,
  input: { readonly press?: number; readonly over?: boolean; readonly full?: boolean } = {},
) =>
  Effect.gen(function* () {
    const events: string[] = [];
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped();
    yield* reportStartupFailure(cause).pipe(
      Effect.provideService(StartupOver, yield* Ref.make(input.over ?? false)),
      Effect.provideService(
        FileSystem.FileSystem,
        input.full
          ? {
              ...fileSystem,
              writeFile: () =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "writeFile",
                    cause: Object.assign(new Error("full"), { code: "ENOSPC" }),
                  }),
                ),
            }
          : fileSystem,
      ),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            stateDir,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.mock(ElectronApp.ElectronApp)({
            whenReady: Effect.void,
            relaunch: () => Effect.sync(() => void events.push("start again")),
            exit: (code) => Effect.sync(() => void events.push(`exit ${code}`)),
          }),
          Layer.mock(ElectronDialog.ElectronDialog)({
            showMessageBox: ({ message, detail }) =>
              Effect.sync(() => {
                events.push(`${message}. ${detail}`);
                return { response: input.press ?? 1, checkboxChecked: false };
              }),
          }),
        ),
      ),
    );
    return events;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("reportStartupFailure", () => {
  const failure = Cause.fail(new Error("The key store is locked."));

  it.effect("says why the app can't start and starts it again when asked", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* report(failure, { full: true }), [
        "SSHCode can't start because the disk is full. Free up some space, then try again.",
      ]);
      assert.deepEqual(yield* report(failure, { press: 0 }), [
        "SSHCode couldn't start. The key store is locked.",
        "start again",
        "exit 0",
      ]);
    }),
  );

  it.effect("stays quiet for a second copy that ends itself and for a quit", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* report(Cause.interrupt()), []);
      assert.deepEqual(yield* report(failure, { over: true }), []);
    }),
  );
});
