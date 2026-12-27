import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ComposerSync from "./ComposerSync.ts";

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "draft-sync-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const open = ComposerSync.ComposerSync.pipe(Effect.provide(ComposerSync.layer));
const id = ThreadId.make("one");
const snapshot = (service: ComposerSync.ComposerSync["Service"]) =>
  service.subscribe().pipe(Stream.runHead, Effect.map(Option.getOrThrow));

describe("paired composers", () => {
  it.effect("serializes writers and never overwrites a newer draft or replays a stale clear", () =>
    Effect.gen(function* () {
      const svc = yield* open;
      const results = yield* Effect.all(
        ["one", "two"].map((text) => svc.write({ target: id, text, base: "" })),
        { concurrency: "unbounded" },
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results[0] ? "one" : "two";
      expect(yield* svc.write({ target: id, text: winner, base: "" })).toBe(true);
      expect(yield* svc.write({ target: id, text: "", base: "" })).toBe(false);
      const restarted = yield* open;
      expect(yield* snapshot(restarted)).toEqual({
        type: "snapshot",
        drafts: [{ target: id, text: winner }],
      });
      expect(yield* restarted.write({ target: id, text: "", base: draftFingerprint(winner) })).toBe(
        true,
      );
      expect(yield* snapshot(yield* open)).toEqual({ type: "snapshot", drafts: [] });
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("sends one full snapshot then only the changed chat, preserving whitespace", () =>
    Effect.gen(function* () {
      const svc = yield* open;
      yield* svc.write({ target: ThreadId.make("other"), text: "untouched", base: "" });
      const ready = yield* Deferred.make<void>();
      const events = yield* svc.subscribe().pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      const text = "\n hello 👋\n  ";
      yield* svc.write({ target: id, text, base: "" });
      yield* svc.write({ target: id, text: "", base: draftFingerprint(text) });
      expect(Array.from(yield* Fiber.join(events))).toEqual([
        { type: "snapshot", drafts: [{ target: "other", text: "untouched" }] },
        { type: "change", draft: { target: id, text } },
        { type: "change", draft: { target: id, text: "" } },
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("reads the file again after it could not be read once", () =>
    Effect.gen(function* () {
      yield* (yield* open).write({ target: id, text: "saved", base: "" });
      const fs = yield* FileSystem.FileSystem;
      let failures = 1;
      const svc = yield* open.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            failures-- > 0
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "readFileString",
                    description: "EMFILE: too many open files",
                  }),
                )
              : fs.readFileString(path, encoding),
        }),
      );
      expect((yield* snapshot(svc).pipe(Effect.flip)).message).toBe(
        "Could not open synced drafts.",
      );
      expect(yield* snapshot(svc)).toEqual({
        type: "snapshot",
        drafts: [{ target: id, text: "saved" }],
      });
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("refuses a damaged file instead of broadcasting a clear", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const dir = path.join(config.stateDir, "private-drafts");
      yield* fs.makeDirectory(dir, { recursive: true });
      const file = path.join(dir, "drafts.json");
      yield* fs.writeFileString(file, "{");
      const svc = yield* open;
      expect(yield* Effect.isFailure(snapshot(svc))).toBe(true);
      expect(yield* Effect.isFailure(svc.write({ target: id, text: "new", base: "" }))).toBe(true);
      expect(yield* fs.readFileString(file)).toBe("{");
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("forgets deleted chat drafts on disk and notifies subscribers", () =>
    Effect.gen(function* () {
      const svc = yield* open;
      const keep = ThreadId.make("keep");
      const dropA = ThreadId.make("drop-a");
      const dropB = ThreadId.make("drop-b");
      yield* svc.write({ target: keep, text: "still here", base: "" });
      yield* svc.write({ target: dropA, text: "secret a", base: "" });
      yield* svc.write({ target: dropB, text: "secret b", base: "" });
      const ready = yield* Deferred.make<void>();
      const events = yield* svc.subscribe().pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      yield* svc.forget([dropA]);
      yield* svc.forget([dropB, ThreadId.make("missing")]);
      expect(Array.from(yield* Fiber.join(events))).toEqual([
        {
          type: "snapshot",
          drafts: [
            { target: keep, text: "still here" },
            { target: dropA, text: "secret a" },
            { target: dropB, text: "secret b" },
          ],
        },
        { type: "change", draft: { target: dropA, text: "" } },
        { type: "change", draft: { target: dropB, text: "" } },
      ]);
      expect(yield* snapshot(yield* open)).toEqual({
        type: "snapshot",
        drafts: [{ target: keep, text: "still here" }],
      });
    }).pipe(Effect.provide(testLayer)),
  );
});
