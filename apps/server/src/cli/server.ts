import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { HttpServerError } from "effect/http";

import * as ServerConfig from "../config.ts";
import { isDiskFullError } from "../persistence/retrySqliteFull.ts";
import { runServer } from "../server.ts";
import { withDesktopLifetime } from "../serverOwnership.ts";
import { type CliServerFlags, resolveServerConfig, sharedServerCommandFlags } from "./config.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const isBusyPort = Schema.is(
  Schema.Struct({ code: Schema.Literal("EADDRINUSE"), port: Schema.Number }),
);

const runServerCommand = (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) =>
  Effect.gen(function* () {
    const logLevel = yield* GlobalFlag.LogLevel;
    const config = yield* resolveServerConfig(flags, logLevel, options);
    return yield* withDesktopLifetime(runServer, config).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
    );
  }).pipe(
    // Keep startup and server logs on the stream the launcher already reads.
    Effect.provideService(References.LogToStderr, false),
    Effect.mapError((cause) => {
      if (isDiskFullError(cause)) {
        return new CliError.UserError({
          cause,
          userMessage:
            "SSHCode could not start because the disk is full. Free some space and try again.",
        });
      }
      if (cause instanceof HttpServerError.ServeError && isBusyPort(cause.cause)) {
        return new CliError.UserError({
          cause,
          userMessage: `Port ${cause.cause.port} is already in use. Choose a different port with --port and try again.`,
        });
      }
      return cause;
    }),
  );

/** Bare words can name existing directories, but must not create typo projects. */
export const runDefaultServerCommand = (flags: CliServerFlags) =>
  Effect.gen(function* () {
    if (Option.isSome(flags.cwd)) {
      const cwd = flags.cwd.value.trim();
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      const explicitPath =
        cwd === "." ||
        cwd === ".." ||
        cwd === "~" ||
        /[/\\]/.test(cwd) ||
        (platform === "win32" && /^[a-z]:/i.test(cwd));
      if (
        !explicitPath &&
        (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")
      ) {
        return yield* new CliError.UserError({
          cause: cwd,
          userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "sshcode --help" for commands or an explicit path such as "sshcode ./my-project" for a new directory.`,
        });
      }
    }
    return yield* runServerCommand(flags, { rejectRunningServer: true });
  });

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Run the SSHCode server."),
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

export const serveCommand = Command.make("serve", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription(
    "Run SSHCode without opening a browser. To pair with a background service, run sshcode pair on the host.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(flags, {
      startupPresentation: "headless",
      forceAutoBootstrapProjectFromCwd: false,
    }),
  ),
);
