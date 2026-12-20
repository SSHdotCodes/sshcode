import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, HarnessDefaultsState } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as HarnessDefaultsService from "./HarnessDefaultsService.ts";

const decodeDefaults = Schema.decodeEffect(Schema.fromJsonString(HarnessDefaultsState));
const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "harness-defaults-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const openService = HarnessDefaultsService.HarnessDefaultsService.pipe(
  Effect.provide(HarnessDefaultsService.layer),
);
const snapshot = (service: HarnessDefaultsService.HarnessDefaultsService["Service"]) =>
  service.subscribe().pipe(Stream.runHead, Effect.map(Option.getOrThrow));

describe("HarnessDefaultsService", () => {
  it.effect(
    "serializes concurrent clients, publishes saved states, and restores the JSON file",
    () =>
      Effect.gen(function* () {
        const service = yield* openService;
        const ready = yield* Deferred.make<void>();
        const observed = yield* service.subscribe().pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(ready);
        const codex = ProviderInstanceId.make("codex");
        yield* Effect.all(
          [
            service.update({
              defaultHarness: codex,
              harnesses: { [codex]: { model: "gpt-6.1-sol" } },
            }),
            service.update({ harnesses: { [codex]: { options: { reasoningEffort: "high" } } } }),
          ],
          { concurrency: "unbounded" },
        );
        const updates = yield* Fiber.join(observed);
        expect(updates).toHaveLength(3);
        const state = yield* snapshot(service);
        expect(state).toEqual({
          defaultHarness: codex,
          harnesses: { [codex]: { model: "gpt-6.1-sol", options: { reasoningEffort: "high" } } },
        });
        const restored = yield* openService;
        expect(yield* snapshot(restored)).toEqual(state);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const contents = yield* fs.readFileString(
          path.join(config.stateDir, "harness-defaults.json"),
        );
        expect(yield* decodeDefaults(contents)).toEqual(state);
        yield* restored.update({ harnesses: { [codex]: { model: null } } });
        expect((yield* snapshot(yield* openService)).harnesses[codex]).toEqual({
          options: { reasoningEffort: "high" },
        });
        yield* restored.update({ defaultHarness: null, harnesses: { [codex]: null } });
        expect(yield* snapshot(yield* openService)).toEqual({ harnesses: {} });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts an update from the file another writer saved while it ran", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const file = path.join(config.stateDir, "harness-defaults.json");
      const service = yield* openService;
      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claudeAgent");
      yield* service.update({ harnesses: { [codex]: { model: "old-model" } } });
      // Another computer's copy replaces the file under the running server.
      yield* fs.writeFileString(
        file,
        `${JSON.stringify({ defaultHarness: claude, harnesses: { [claude]: { model: "copied" } } })}\n`,
      );
      yield* service.update({ harnesses: { [codex]: { model: "new-model" } } });
      const expected = {
        defaultHarness: claude,
        harnesses: { [claude]: { model: "copied" }, [codex]: { model: "new-model" } },
      };
      expect(yield* decodeDefaults(yield* fs.readFileString(file))).toEqual(expected);
      expect(yield* snapshot(service)).toEqual(expected);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "a running Remote server picks up a copied effort and its removal before the next turn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const file = path.join(config.stateDir, "harness-defaults.json");
        const service = yield* openService;
        const copied = { harnesses: { codex_work: { options: { reasoningEffort: "xhigh" } } } };
        yield* fs.writeFileString(file, JSON.stringify(copied));
        expect(yield* service.get).toEqual(copied);
        expect(yield* snapshot(service)).toEqual(copied);
        yield* fs.remove(file);
        expect(yield* service.get).toEqual({ harnesses: {} });
      }).pipe(
        Effect.scoped,
        Effect.provide(testLayer),
        Effect.provideService(HostProcess.Environment, { T3CODE_REMOTE_MACHINE: "1" }),
      ),
  );

  it.effect("Remote readers share one file check, so a slow disk cannot queue one per reader", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const file = path.join(config.stateDir, "harness-defaults.json");
      const copied = { harnesses: { codex_work: { options: { reasoningEffort: "xhigh" } } } };
      yield* fs.writeFileString(file, JSON.stringify(copied));
      const diskReturns = yield* Deferred.make<void>();
      const checkStarted = yield* Queue.unbounded<void>();
      let slowDisk = false;
      let checks = 0;
      const service = yield* openService.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // The service builds its check once, so decide per run.
          stat: (target) =>
            Effect.suspend(() =>
              slowDisk && target === file
                ? Effect.sync(() => {
                    checks += 1;
                  }).pipe(
                    Effect.andThen(Queue.offer(checkStarted, undefined)),
                    Effect.andThen(Deferred.await(diskReturns)),
                    Effect.andThen(fs.stat(target)),
                  )
                : fs.stat(target),
            ),
        }),
      );
      slowDisk = true;
      // A client that disconnects mid-check must not strand the readers behind it.
      const abandoned = yield* Effect.forkChild(service.get, { startImmediately: true });
      yield* Queue.take(checkStarted);
      yield* Fiber.interrupt(abandoned);
      const readers = yield* Effect.forEach(Array.from({ length: 20 }), () =>
        Effect.forkChild(service.get, { startImmediately: true }),
      );
      yield* Deferred.succeed(diskReturns, undefined);
      expect(yield* Fiber.joinAll(readers)).toEqual(Array.from({ length: 20 }, () => copied));
      expect(checks).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(testLayer),
      Effect.provideService(HostProcess.Environment, { T3CODE_REMOTE_MACHINE: "1" }),
    ),
  );

  it.effect(
    "preserves a newer personal pick over a stale copy, rejects future and malformed writes, and persists resets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const file = config.stateDir + "/harness-defaults.json";
        const service = yield* openService;
        const key = "gemini-4-neon";
        const remember = (value: string | null, pickedAt: number) =>
          service.rememberEfforts!({ [key]: { value, pickedAt } });
        yield* remember("high", 200);
        yield* remember("xhigh", 100);
        yield* remember("medium", Number.MAX_SAFE_INTEGER);
        const stale = {
          harnesses: { codex: { options: { reasoningEffort: "xhigh" } } },
          modelEfforts: { [key]: { value: "medium", pickedAt: 50 } },
        };
        yield* fs.writeFileString(file, JSON.stringify(stale));
        const current = { ...stale, modelEfforts: { [key]: { value: "high", pickedAt: 200 } } };
        expect(yield* service.get).toEqual(current);
        expect(yield* snapshot(yield* openService)).toEqual(current);
        yield* remember(null, 300);
        yield* remember("low", 250);
        expect((yield* service.get).modelEfforts?.[key]).toEqual({ value: null, pickedAt: 300 });
        expect(yield* remember("do not persist", 400).pipe(Effect.flip)).toMatchObject({
          operation: "decode",
        });
        yield* fs.writeFileString(file, "{invalid");
        expect(yield* remember("low", 500).pipe(Effect.flip)).toMatchObject({ operation: "write" });
        expect(yield* fs.readFileString(file)).toBe("{invalid");
      }).pipe(
        Effect.scoped,
        Effect.provide(testLayer),
        Effect.provideService(HostProcess.Environment, { T3CODE_REMOTE_MACHINE: "1" }),
      ),
  );

  it.effect("sets corrupt storage aside and starts empty rather than blocking startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const filePath = path.join(config.stateDir, "harness-defaults.json");
      yield* fs.writeFileString(filePath, "{broken");
      const service = yield* openService;
      expect(yield* snapshot(service)).toEqual({ harnesses: {} });
      expect(yield* fs.readFileString(`${filePath}.unreadable`)).toBe("{broken");
      expect(yield* fs.exists(filePath)).toBe(false);
      yield* fs.writeFileString(filePath, "{broken-again");
      yield* openService;
      expect(yield* fs.readFileString(`${filePath}.unreadable`)).toBe("{broken");
      expect(yield* fs.readFileString(`${filePath}.unreadable.1`)).toBe("{broken-again");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not publish an operation whose atomic write failed", () =>
    Effect.gen(function* () {
      const service = yield* openService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.join(config.stateDir, "harness-defaults.json"));
      const error = yield* service
        .update({ defaultHarness: ProviderInstanceId.make("codex") })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "HarnessDefaultsError", operation: "write" });
      expect(yield* snapshot(service)).toEqual({ harnesses: {} });
      expect(
        (yield* fs.readDirectory(config.stateDir)).filter((name) =>
          name.startsWith("harness-defaults.json"),
        ),
      ).toEqual(["harness-defaults.json"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
