import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import { checkCodexProviderStatus } from "./CodexProvider.ts";

const claudeSettings = Schema.decodeSync(ClaudeSettings)({});
const codexSettings = Schema.decodeSync(CodexSettings)({});

/** A program that hangs at `--version` and ignores the request to stop; `started` waits until it does. */
const stuckProgram = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stuck-version-" });
  const pipe = `${directory}/started`;
  yield* spawner.exitCode(ChildProcess.make("mkfifo", [pipe]));
  const binaryPath = `${directory}/program`;
  yield* fs.writeFileString(
    binaryPath,
    `#!/bin/sh\ntrap '' TERM\necho $$ > '${pipe}'\nwhile :; do sleep 0.1; done\n`,
    { mode: 0o755 },
  );
  return { binaryPath, started: fs.readFileString(pipe) };
});

if (HostProcess.Platform.defaultValue() !== "win32")
  it.effect("a program stuck at its version is ended, and its account says it did not start", () =>
    Effect.gen(function* () {
      const claude = yield* stuckProgram;
      const claudeCheck = yield* Effect.forkChild(
        checkClaudeProviderStatus({
          ...claudeSettings,
          enabled: true,
          binaryPath: claude.binaryPath,
        }),
      );
      yield* claude.started;
      yield* TestClock.adjust("20 seconds");
      expect((yield* Fiber.join(claudeCheck)).status).toBe("error");

      const codex = yield* stuckProgram;
      const codexCheck = yield* Effect.forkChild(
        checkCodexProviderStatus(
          { ...codexSettings, enabled: true, binaryPath: codex.binaryPath },
          () =>
            Effect.fail(
              new CodexErrors.CodexAppServerTransportError({
                operation: "read-input-stream",
                cause: null,
              }),
            ),
        ),
      );
      yield* codex.started;
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(codexCheck)).version).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
