import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useWatchedSignals } from "@t3tools/shared/testing/watchedSignals";
import * as Effect from "effect/Effect";

import { endLeftoverGroup, identifyGroup, linuxGroupStartTime } from "./processGroup.ts";

const watchSignals = useWatchedSignals();

// Its group is `kill(-1)`: every process of this user. A stand-in for a program often has pid 1.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "never takes process 1 for a program a server left",
  () =>
    Effect.gen(function* () {
      const signalled = watchSignals();
      for (const pid of [1, 0, -1]) {
        expect(yield* identifyGroup(pid)).toBeUndefined();
        // A file can name it anyway, with the right start time.
        const startTime = yield* Effect.promise(() => linuxGroupStartTime(pid));
        yield* endLeftoverGroup({ pid, startTime: startTime ?? "" }, "watcher");
      }
      expect(signalled).toEqual([]);
    }),
);
