// @effect-diagnostics nodeBuiltinImport:off -- the test looks at the blocks a file really holds.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { keepDiskReserve, releaseDiskReserve, RESERVE_BYTES, reservePath } from "./diskReserve.ts";

const MB = 1024 ** 2;
const free = (megabytes: number) => Effect.succeed(megabytes * MB);

describe("disk reserve", () => {
  it.effect("gives a start room on a full disk, several times in a row", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const reserved = () =>
        NodeFS.statSync(reservePath(stateDir), { throwIfNoEntry: false })?.size ?? 0;

      yield* keepDiskReserve(stateDir, free(500));
      assert.equal(reserved(), 0, "none is taken from a disk that is nearly full");
      yield* keepDiskReserve(stateDir, free(50_000));
      assert.equal(reserved(), RESERVE_BYTES);
      assert.isAtLeast(NodeFS.statSync(reservePath(stateDir)).blocks * 512, RESERVE_BYTES);

      yield* releaseDiskReserve(stateDir, free(20));
      assert.equal(reserved(), RESERVE_BYTES, "a start with room leaves it alone");
      const left: number[] = [];
      for (let start = 0; start < 5; start += 1) {
        yield* releaseDiskReserve(stateDir, free(0));
        left.push(reserved() / MB);
      }
      assert.deepEqual(left, [16, 8, 4, 0, 0]);

      yield* keepDiskReserve(stateDir, free(50_000));
      assert.equal(reserved(), RESERVE_BYTES);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
