import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { trimServiceLog } from "./serviceLog.ts";

it.layer(NodeServices.layer)("the service log", (it) => {
  it.effect("keeps its newest whole lines, and what is appended afterwards", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-log-" });
      const log = path.join(folder, "boot-service.log");
      const lines = Array.from({ length: 100 }, (_, index) => `line ${index}\n`);
      // As systemd holds it for the whole life of the service.
      const service = yield* fs.open(log, { flag: "a" });
      const write = (text: string) => service.write(new TextEncoder().encode(text));
      yield* write(lines.join(""));
      const trim = (above: number) =>
        Effect.promise(() => trimServiceLog(log, { above, keep: 100 }));

      expect(yield* trim(10_000)).toBe(false);
      expect(yield* fs.readFileString(log)).toBe(lines.join(""));

      expect(yield* trim(500)).toBe(true);
      yield* write("after\n");
      expect(yield* fs.readFileString(log)).toBe(`${lines.slice(-12).join("")}after\n`);
      expect(yield* trim(500)).toBe(false);
    }),
  );

  it.effect("leaves a missing log and a link alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-log-" });
      const target = path.join(folder, "somewhere-else");
      const log = path.join(folder, "boot-service.log");
      const trim = Effect.promise(() => trimServiceLog(log, { above: 1, keep: 1 }));
      expect(yield* trim).toBe(false);
      yield* fs.writeFileString(target, "text of somebody else\n");
      yield* fs.symlink(target, log);
      expect(yield* trim).toBe(false);
      expect(yield* fs.readFileString(target)).toBe("text of somebody else\n");
    }),
  );
});
