import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  listLoginShellCandidates,
  mergePathEntries,
  OWN_LOGIN_SHELL_TIMEOUT_MS,
  readEnvironmentFromLoginShell,
  readPathFromLaunchctl,
  resolveWindowsEnvironment,
} from "@t3tools/shared/shell";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

function logPathHydrationWarning(message: string, error?: unknown): void {
  process.stderr.write(
    `[server] ${message} ${error instanceof Error ? error.message : (error ?? "")}\n`,
  );
}

function hydratePosixPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  let shellEnvironment: Partial<Record<string, string>> = {};
  for (const [index, shell] of listLoginShellCandidates(platform, env.SHELL).entries()) {
    try {
      // mise's record of the PATH entries it added. It must travel with the
      // shell's PATH, or `mise x` can rebuild PATH behind a same-named wrapper
      // (`exec mise x claude -- claude`) that then re-runs itself forever.
      shellEnvironment = readEnvironmentFromLoginShell(
        shell,
        ["PATH", "__MISE_DIFF"],
        undefined,
        index === 0 ? OWN_LOGIN_SHELL_TIMEOUT_MS : undefined,
      );
    } catch (error) {
      logPathHydrationWarning(`Failed to read PATH from login shell ${shell}.`, error);
    }

    if (shellEnvironment.PATH) break;
  }

  const shellPath = shellEnvironment.PATH;
  const launchctlPath = platform === "darwin" && !shellPath ? readPathFromLaunchctl() : undefined;
  const mergedPath = mergePathEntries(shellPath ?? launchctlPath, env.PATH, platform);
  if (mergedPath) {
    env.PATH = mergedPath;
  }
  if (shellPath && shellEnvironment.__MISE_DIFF) {
    env.__MISE_DIFF = shellEnvironment.__MISE_DIFF;
  }
}

export function hydratePosixHome(
  env: NodeJS.ProcessEnv,
  resolveHomeDir = () => NodeOS.userInfo().homedir,
): void {
  if ((env.HOME?.trim() ?? "").length > 0) return;

  const homeDir = resolveHomeDir();
  if (homeDir.length > 0) {
    env.HOME = homeDir;
  }
}

export const fixPath = Effect.fn("fixPath")(function* (options?: {
  readonly shellEnvironmentPrepared?: boolean | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  if (platform === "win32") {
    const repairedEnvironment = yield* resolveWindowsEnvironment(env).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
          return {} as Partial<NodeJS.ProcessEnv>;
        }),
      ),
    );
    for (const [key, value] of Object.entries(repairedEnvironment)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return;
  }

  if (platform !== "darwin" && platform !== "linux") return;

  yield* Effect.sync(() => hydratePosixHome(env)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate HOME from the user account.", defect);
      }),
    ),
  );
  if (options?.shellEnvironmentPrepared === true) return;
  yield* Effect.sync(() => hydratePosixPath(env, platform)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
      }),
    ),
  );
});

/**
 * Adds the folders where the agents' own installers put their program (`~/.local/bin` for Claude,
 * Codex and others) as the last places to look. A new Mac or Linux account does not search them,
 * and one may appear only while the server runs, so an agent installed from the app would stay
 * "not installed".
 */
export const addInstallerPath = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const home = env.HOME?.trim();
  // Without a PATH the system default applies, which one entry would replace.
  if ((platform !== "darwin" && platform !== "linux") || !home || !env.PATH) return;
  for (const folder of [".local/bin", ".grok/bin", ".opencode/bin"]) {
    const directory = `${home}/${folder}`;
    if (!env.PATH.split(":").includes(directory)) env.PATH = `${env.PATH}:${directory}`;
  }
});

export const expandHomePath = Effect.fn(function* (input: string) {
  const { join } = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(home, input.slice(2));
  }
  return input;
});

export const resolveBaseDir = Effect.fn(function* (raw: string | undefined) {
  const { join, resolve } = yield* Path.Path;
  if (!raw || raw.trim().length === 0) {
    return join(yield* HostProcess.HomeDirectory, ".sshcode");
  }
  return resolve(yield* expandHomePath(raw.trim()));
});

/** Desktop processes can start before the user's shell exports exist. Never log shell output. */
const readLoginShellEnvironment = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin" && platform !== "linux") return {};
  const [shell] = listLoginShellCandidates(platform, (yield* HostProcess.Environment).SHELL);
  if (!shell) return {};
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const marker = "\0SSHC_ENV\0";
  const endMarker = "\0SSHC_END\0";
  const output = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        shell,
        ["-ilc", "printf '\\000SSHC_ENV\\000'; /usr/bin/env -0 && printf '\\000SSHC_END\\000'"],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        },
      ),
    );
    // A program that a startup file left running keeps the output open after the shell ended,
    // so the answer counts once it is complete and the shell is gone.
    const complete = yield* Deferred.make<void>();
    let text = "";
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.tap((chunk) => {
        text += chunk;
        return text.includes(endMarker) ? Deferred.succeed(complete, undefined) : Effect.void;
      }),
      Stream.interruptWhen(Effect.andThen(Deferred.await(complete), child.exitCode)),
      Stream.runDrain,
    );
    return (yield* child.exitCode) === 0 ? text : "";
  }).pipe(Effect.scoped, Effect.timeout("5 seconds"), Effect.option);
  const text = Option.getOrElse(output, () => "");
  const start = text.indexOf(marker);
  const end = text.lastIndexOf(endMarker);
  if (start === -1 || end < start + marker.length) return {};
  return Object.fromEntries(
    text
      .slice(start + marker.length, end)
      .split("\0")
      .flatMap((entry) => {
        const equals = entry.indexOf("=");
        return equals > 0 ? [[entry.slice(0, equals), entry.slice(equals + 1)]] : [];
      }),
  );
});

export const LOGIN_SHELL_CACHE_PERIOD_MS = 10 * 60_000;
export const makeLoginShellEnvironmentCache = Effect.fn(function* <R>(
  read: Effect.Effect<Readonly<Record<string, string>>, never, R>,
) {
  const lock = yield* Semaphore.make(1);
  let cached: { values: Readonly<Record<string, string>>; at: number } | undefined;
  return (names: readonly string[]) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
          !cached ||
          (now - cached.at >= LOGIN_SHELL_CACHE_PERIOD_MS &&
            names.some((name) => !Object.hasOwn(cached!.values, name)))
        ) {
          cached = { values: yield* read, at: now };
        }
        return cached.values;
      }),
    );
});
export const loginShellEnvironmentCache = makeLoginShellEnvironmentCache(readLoginShellEnvironment);
