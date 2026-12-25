import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { resolveClaudeMaintenance } from "./ClaudeDriver.ts";

if (HostProcess.Platform.defaultValue() !== "win32")
  it.effect("the newest Claude is read from the channel `claude update` follows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-claude-channel-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const binaryPath = `${home}/.local/bin/claude`;
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.makeDirectory(`${home}/.claude`);
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
      const channel = resolveClaudeMaintenance({ binaryPath, env: { PATH: "" } }).pipe(
        Effect.map((capabilities) => capabilities.latestVersionUrl?.split("/").at(-1)),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );

      expect(yield* channel).toBe("latest");
      const settings = `${home}/.claude/settings.json`;
      yield* fs.writeFileString(settings, '{"autoUpdatesChannel":"stable","model":"opus"}');
      expect(yield* channel).toBe("stable");
      yield* fs.writeFileString(settings, '{"autoUpdatesChannel":"latest"}');
      expect(yield* channel).toBe("latest");
      yield* fs.writeFileString(settings, "not json");
      expect(yield* channel).toBe("latest");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
