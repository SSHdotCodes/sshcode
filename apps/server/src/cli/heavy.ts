import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";

import { runHeavyCommand, setHeavyCommandExitCode } from "../heavy/queue.ts";
import { baseDirFlag } from "./config.ts";

const callerEnvironment = { ...process.env };

export const heavyCommand = Command.make("heavy", {
  remote: Flag.Boolean("remote").pipe(
    Flag.withDescription("Run through the configured remote runner, falling back to a local slot."),
    Flag.withDefault(false),
  ),
  baseDir: baseDirFlag,
  stage2: Flag.Boolean("stage2").pipe(Flag.withDefault(false)),
  command: Argument.String("command").pipe(Argument.variadic({ min: 1 })),
}).pipe(
  Command.withDescription("Run a typecheck or test suite in a shared heavy-command slot."),
  Command.withHandler((input) =>
    runHeavyCommand({
      command: input.command,
      remote: input.remote,
      baseDir: Option.getOrUndefined(input.baseDir),
      stage2: input.stage2,
      environment: callerEnvironment,
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          setHeavyCommandExitCode(result.exitCode);
          process.exitCode = result.exitCode;
        }),
      ),
      Effect.asVoid,
    ),
  ),
);
