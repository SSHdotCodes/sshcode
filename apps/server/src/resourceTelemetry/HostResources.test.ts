import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostResources from "./HostResources.ts";

it.effect("excludes inactive anonymous memory from available Mac memory", () =>
  Effect.gen(function* () {
    const host = yield* HostResources.HostResources;
    // Of the file-backed pages, 20 are speculative.
    assert.equal(yield* host.availableMemoryBytes, (10 + 5 + 80) * 16384);
  }).pipe(
    Effect.provide(
      HostResources.layer.pipe(
        Layer.provide([
          FileSystem.layerNoop({}),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
            string: () =>
              Effect.succeed(
                [
                  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
                  "Pages free: 10.",
                  "Pages inactive: 800.",
                  "Pages speculative: 20.",
                  "Pages purgeable: 5.",
                  "File-backed pages: 80.",
                ].join("\n"),
              ),
          }),
        ]),
      ),
    ),
  ),
);
