// @effect-diagnostics nodeBuiltinImport:off - execvp's X_OK test has no Effect FileSystem equivalent.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { envTrampoline, supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NetworkDrives from "./NetworkDrives.ts";
import * as PathsAtHand from "./PathsAtHand.ts";
import * as SpawnLauncher from "./SpawnLauncher.ts";

// libuv's _PATH_DEFPATH, searched when the child environment has no PATH.
const DEFAULT_PATH = "/usr/bin:/bin";

// A check on a hung mount holds a libuv threadpool thread until the mount answers, and the
// pool's four threads also compress every WebSocket frame. Checks therefore run one at a time
// per directory and two at a time overall; the rest wait without holding a thread.
const CHECK_LIMIT = 2;
const directoryTails = new Map<string, Promise<unknown>>();
const waiting: Array<() => void> = [];
let running = 0;

const access = async (path: string, mode: number) => {
  if (running < CHECK_LIMIT) running++;
  else await new Promise<void>((resume) => waiting.push(resume));
  try {
    await NodeFSP.access(path, mode);
    return undefined;
  } catch (error) {
    return error as NodeJS.ErrnoException;
  } finally {
    // A waiter takes over the slot.
    const next = waiting.shift();
    if (next === undefined) running--;
    else next();
  }
};

/** The errno error of `access(path, mode)`, or undefined when it passes. */
const check = Effect.fnUntraced(function* (directory: string, path: string, mode: number) {
  const linux = (yield* HostProcess.Platform) === "linux";
  // A drive has its own slots, so two that hang do not hold up every program on local folders.
  const drive = (yield* NetworkDrives.driveFor)(path);
  if (drive === undefined) {
    if (linux && PathsAtHand.has(path)) return lookNow(path, mode);
    const error = yield* checkLocal(directory, path, mode);
    if (linux) PathsAtHand.lookedUp(path);
    return error;
  }
  return yield* NetworkDrives.onDrive(
    drive,
    Effect.promise(() =>
      NodeFSP.access(path, mode).then(
        () => undefined,
        (error: NodeJS.ErrnoException) => error,
      ),
    ),
  );
});

const lookNow = (path: string, mode: number) => {
  try {
    NodeFS.accessSync(path, mode);
    return undefined;
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
};

const checkLocal = (directory: string, path: string, mode: number) => {
  const result = (directoryTails.get(directory) ?? Promise.resolve()).then(() =>
    // Those in front may have shown by now that this place answers at once.
    PathsAtHand.has(path) ? lookNow(path, mode) : access(path, mode),
  );
  directoryTails.set(directory, result);
  void result.then(() => {
    if (directoryTails.get(directory) === result) directoryTails.delete(directory);
  });
  return Effect.promise(() => result);
};

// The PATH the child searches, from the environment Effect's Node spawner gives it.
const childPath = ({ env, extendEnv }: ChildProcess.CommandOptions) => {
  if (env === undefined) return process.env.PATH;
  if (!Object.hasOwn(env, "PATH")) return extendEnv === true ? process.env.PATH : undefined;
  return env.PATH;
};

// Effect's Node spawner reports errno failures with this reason for each code.
const errnoReason = (code: string | undefined): PlatformError.SystemErrorTag => {
  switch (code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
      return "PermissionDenied";
    case "ENOTDIR":
    case "ELOOP":
      return "BadResource";
    default:
      return "Unknown";
  }
};

// The spawn error Effect's Node spawner reports when execvp fails with `code`.
const spawnFailure = (command: ChildProcess.StandardCommand, code: "ENOENT" | "EACCES") => {
  const syscall = `spawn ${command.command}`;
  return PlatformError.systemError({
    _tag: errnoReason(code),
    module: "ChildProcess",
    method: "spawn",
    pathOrDescriptor: `${command.command} ${command.args.join(" ")}`,
    syscall,
    cause: Object.assign(new Error(`${syscall} ${code}`), {
      errno: code === "ENOENT" ? -2 : -13,
      code,
      syscall,
      path: command.command,
      spawnargs: [...command.args],
    }),
  });
};

// The error of the `FileSystem.access(cwd)` Effect's Node spawner runs before it spawns.
const cwdFailure = (cwd: string, cause: NodeJS.ErrnoException) =>
  PlatformError.systemError({
    _tag: errnoReason(cause.code),
    module: "FileSystem",
    method: "access",
    pathOrDescriptor: cwd,
    syscall: cause.syscall,
    cause,
  });

// Where each command was last found. Every check waits for the event loop, 10 to 40 ms on a busy
// server, and a PATH can hold a dozen folders in front of git's.
const FOUND_MAX = 256;
const lastFound = new Map<string, string>();

/**
 * Fails as a native spawn does when the command is missing or not executable: callers read
 * that error to tell a CLI that is not installed from one that failed. execvp reports EACCES
 * when a candidate exists but cannot be run, and ENOENT otherwise. It never picks the file: the
 * child searches the PATH itself, so any candidate that can run is a yes.
 */
const findExecutable = Effect.fnUntraced(function* (
  command: ChildProcess.StandardCommand,
  cwd: string | undefined,
) {
  // Joined as text: the kernel resolves `..` after a symlink differently from a normalized path.
  const fromCwd = (path: string) =>
    cwd === undefined || path.startsWith("/") ? path : `${cwd}/${path}`;
  const candidates = command.command.includes("/")
    ? [fromCwd(command.command)]
    : (childPath(command.options) ?? DEFAULT_PATH)
        .split(":")
        .map((entry) => `${fromCwd(entry || ".")}/${command.command}`);
  const runnable = (candidate: string) =>
    check(candidate.slice(0, candidate.lastIndexOf("/")) || "/", candidate, NodeFS.constants.X_OK);
  const key = candidates.length === 1 ? undefined : candidates.join(":");
  const known = key === undefined ? undefined : lastFound.get(key);
  if (known !== undefined && (yield* runnable(known)) === undefined) return;
  let denied = false;
  for (const candidate of candidates) {
    const error = yield* runnable(candidate);
    if (error === undefined && key !== undefined) {
      lastFound.delete(key);
      if (lastFound.size >= FOUND_MAX) lastFound.delete(lastFound.keys().next().value!);
      lastFound.set(key, candidate);
    }
    // Any other errno is left for `env` to report through its exit code.
    if (error === undefined || (error.code !== "ENOENT" && error.code !== "EACCES")) return;
    denied ||= error.code === "EACCES";
  }
  return yield* spawnFailure(command, denied ? "EACCES" : "ENOENT");
});

// Where `xcode-select` looks for Apple's developer tools. Without any of them, `/usr/bin/git`
// only opens Apple's install dialog and fails, every time it runs.
const APPLE_TOOLS = [
  "/var/db/xcode_select_link",
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app",
];

// Only the answer yes is kept, so git works as soon as the tools are installed.
let appleToolsFound = false;
const hasAppleTools = Effect.fnUntraced(function* (options: ChildProcess.CommandOptions) {
  if (options.env?.DEVELOPER_DIR || process.env.DEVELOPER_DIR) return true;
  for (const path of appleToolsFound ? [] : APPLE_TOOLS) {
    const error = yield* check("/", path, NodeFS.constants.F_OK);
    if (error?.code !== "ENOENT") appleToolsFound = true;
    if (appleToolsFound) break;
  }
  return appleToolsFound;
});

/** On a Mac without developer tools, fails a git command as if git were not there: it is not. */
const refuseGitStandIn: (
  command: ChildProcess.Command,
) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fnUntraced(function* (command) {
  if (command._tag !== "StandardCommand") {
    yield* refuseGitStandIn(command.left);
    return yield* refuseGitStandIn(command.right);
  }
  // Background git runs as `nice -n 15 git ...`.
  const program = command.command === "nice" ? command.args[2] : command.command;
  if (program !== "git" && program !== "/usr/bin/git") return;
  if (yield* hasAppleTools(command.options)) return;
  // Another git, such as Homebrew's, that comes first on the PATH is fine.
  if (program === "git") {
    for (const entry of (childPath(command.options) ?? DEFAULT_PATH).split(":")) {
      if (entry === "/usr/bin") break;
      const error = yield* check(entry, `${entry}/git`, NodeFS.constants.X_OK);
      if (error === undefined) return;
    }
  }
  return yield* spawnFailure(command, "ENOENT");
});

// The same command with its environment written out, so the launcher can start it.
const fromLauncher = (command: ChildProcess.StandardCommand) => {
  const { env, extendEnv, ...options } = command.options;
  return ChildProcess.make(command.command, command.args, {
    ...options,
    env: SpawnLauncher.markForLauncher(
      env === undefined || extendEnv === true ? { ...process.env, ...env } : env,
    ),
  });
};

const make = Effect.gen(function* () {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* HostProcess.Platform) === "win32") return native;
  if (!(yield* Effect.promise(supportsEnvChdir))) return native;
  const path = yield* Path.Path;

  // Runs inside the NonBlockingSpawner.spawn span.
  const prepareStandard = Effect.fnUntraced(function* (input: ChildProcess.StandardCommand) {
    const { cwd: givenCwd, shell, ...options } = input.options;
    // Effect rejects a shell command with arguments, and a NUL, itself.
    if ((shell && input.args.length > 0) || input.command.includes("\0")) return input;
    // Node's shell mode on Unix, spelled out so the trampoline can run it.
    const command = shell
      ? ChildProcess.make(typeof shell === "string" ? shell : "/bin/sh", ["-c", input.command])
      : input;
    // Checked as given and entered resolved, as Effect's Node spawner does.
    const cwd = givenCwd === undefined ? undefined : path.resolve(givenCwd);
    const trampoline = envTrampoline(command.command, command.args, cwd);
    if (trampoline === undefined) return input;
    // Both at once, though a missing folder is the error to report when both fail.
    const [cwdError, found] = yield* Effect.all(
      [
        givenCwd === undefined || cwd === undefined
          ? Effect.undefined
          : check(cwd, givenCwd, NodeFS.constants.F_OK),
        Effect.exit(findExecutable(ChildProcess.make(command.command, command.args, options), cwd)),
      ],
      { concurrency: 2 },
    );
    if (givenCwd !== undefined && cwdError !== undefined) {
      return yield* cwdFailure(givenCwd, cwdError);
    }
    yield* found;
    return ChildProcess.make(trampoline.command, trampoline.args, options);
  });

  const prepare = (
    command: ChildProcess.Command,
  ): Effect.Effect<ChildProcess.Command, PlatformError.PlatformError> =>
    command._tag === "StandardCommand"
      ? prepareStandard(command)
      : Effect.map(Effect.all([prepare(command.left), prepare(command.right)]), ([left, right]) =>
          ChildProcess.pipeTo(left, right, command.options),
        );

  return ChildProcessSpawner.make(
    Effect.fn("NonBlockingSpawner.spawn")(function* (command) {
      const prepared = yield* prepare(command);
      if (prepared._tag !== "StandardCommand" || SpawnLauncher.launcherPid() === undefined) {
        return yield* native.spawn(prepared);
      }
      return yield* native.spawn(fromLauncher(prepared)).pipe(
        // The launcher died before it answered, and nobody has used the streams yet.
        Effect.catchIf(
          (error) => error.reason.cause instanceof SpawnLauncher.LauncherLostError,
          () => native.spawn(prepared),
        ),
      );
    }),
  );
});

/**
 * Where `/usr/bin/env` takes `-C` (Linux with GNU coreutils, recent macOS), replaces the
 * provided `ChildProcessSpawner` with one that never hands libuv a cwd or a PATH search, so a
 * hung network mount stalls only the child. Elsewhere it passes the provided one through.
 * While a `SpawnLauncher` runs, commands start from it instead of forking the server.
 * On a Mac without developer tools, git commands fail as "not found".
 */
export const layer = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* make;
    if ((yield* HostProcess.Platform) !== "darwin") return spawner;
    return ChildProcessSpawner.make((command) =>
      Effect.andThen(refuseGitStandIn(command), spawner.spawn(command)),
    );
  }),
);
