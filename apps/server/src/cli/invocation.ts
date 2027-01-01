import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ServerInstallation } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";

export type CliRunner = "npx" | "pnpm dlx" | "bunx";

/**
 * How the CLI was launched, judged by where its entry script lives. Each
 * package runner executes out of a distinctive cache/temp layout:
 *
 *   npx      ~/.npm/_npx/<hash>/node_modules/...
 *   pnpm dlx ~/.cache/pnpm/dlx/..., $PNPM_HOME/.pnpm/dlx/...,
 *            or %LOCALAPPDATA%/pnpm-cache/dlx/... on Windows
 *   bunx     ~/.bun/install/cache/... or $TMPDIR/bunx-<uid>-<spec>/...
 *
 * Global installs and repo checkouts match none of these and return null.
 * Detection is best-effort; callers must fail closed to a plain `sshcode` command.
 */
function detectCliRunner(entryPath: string): CliRunner | null {
  const path = entryPath.replaceAll("\\", "/");
  if (path.includes("/_npx/")) {
    return "npx";
  }
  if (
    path.includes("/pnpm/dlx/") ||
    path.includes("/.pnpm/dlx/") ||
    path.includes("/pnpm-cache/dlx/")
  ) {
    return "pnpm dlx";
  }
  if (path.includes("/.bun/install/cache/") || path.includes("/bunx-")) {
    return "bunx";
  }
  return null;
}

const InstallManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  bin: Schema.optionalKey(Schema.Struct({ sshcode: Schema.String })),
  optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeInstallManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallManifest));

/** Prove the running package and its global bin belong together before suggesting an update. */
export const resolveServerInstallation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = yield* HostProcess.Arguments;
  const executable = yield* HostProcess.IsExecutable;
  const executablePath = yield* HostProcess.ExecutablePath;
  const platform = yield* HostProcess.Platform;
  const entry = yield* fs.realPath(executable ? executablePath : (args[1] ?? ""));
  const match =
    /^(.*)\/lib\/node_modules\/sshcode\/(?:dist\/bin\.mjs|bin\/sshcode\.js|node_modules\/@sshdotcodes\/sshcode-[^/]+\/sshcode)$/.exec(
      entry,
    );
  if (!match) {
    const runner = detectCliRunner(entry);
    return runner === null
      ? null
      : ({ kind: runner === "pnpm dlx" ? "pnpm-dlx" : runner } satisfies ServerInstallation);
  }
  // A global prefix can contain runner-like names; prove its ownership first.
  // Windows shims and other package managers need their own ownership proof.
  if (platform === "win32") return null;
  const prefix = match[1] || "/";
  if (
    prefix.includes("/node_modules/") ||
    /\/(?:Cellar|Caskroom)\//i.test(prefix) ||
    /\/mise\/installs\/(?!node\/)[^/]+\//.test(prefix)
  )
    return null;

  const packageRoot = path.join(prefix, "lib/node_modules/sshcode");
  const manifest = yield* fs
    .readFileString(path.join(packageRoot, "package.json"))
    .pipe(Effect.flatMap(decodeInstallManifest));
  if (manifest.name !== "sshcode" || !manifest.bin) return null;
  const bin = yield* fs.realPath(path.join(packageRoot, manifest.bin.sshcode));
  const globalBin = yield* fs.realPath(path.join(prefix, "bin/sshcode"));
  if (globalBin !== bin) return null;
  if (executable) {
    const nativeManifest = yield* fs
      .readFileString(path.join(path.dirname(entry), "package.json"))
      .pipe(Effect.flatMap(decodeInstallManifest));
    if (
      manifest.bin.sshcode !== "./bin/sshcode.js" ||
      manifest.optionalDependencies?.[nativeManifest.name] !== nativeManifest.version ||
      nativeManifest.version !== manifest.version
    )
      return null;
  } else if (bin !== entry) {
    return null;
  }
  return { kind: "npm-global", prefix } satisfies ServerInstallation;
}).pipe(Effect.orElseSucceed(() => null));

/**
 * `sshcode <subcommand>` for a person to run. Never a package runner (`npx sshcode …`)
 * or an npm install: no `sshcode` package is published on npm, so whoever registers
 * the name would run code on everyone who followed the hint. A run from a runner
 * cache gets the plain command like any other install.
 */
export const resolveCliCommand = (subcommand: string, args: ReadonlyArray<string> = []) =>
  Effect.succeed(`sshcode ${[subcommand, ...args.map(shellWord)].join(" ")}`);

/** Quotes `value` for a POSIX shell when it needs it. */
const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

/** Give subprocesses an executable entry point when this server was started with Node. */
export const installScriptCliLauncher = Effect.fn("installScriptCliLauncher")(function* (input: {
  readonly baseDir: string;
  readonly stateDir: string;
}) {
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  if (env.T3CODE_CLI_PATH?.trim() || platform === "win32" || (yield* HostProcess.IsExecutable))
    return;
  const entry = (yield* HostProcess.Arguments)[1];
  if (!entry) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const directory = path.join(input.stateDir, "bin");
  const launcher = path.join(directory, "t3");
  yield* fs.makeDirectory(directory, { recursive: true });
  const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".t3-" });
  const script = path.join(staging, "t3");
  yield* fs.writeFileString(
    script,
    [
      "#!/bin/sh",
      'if [ "${T3CODE_HOME+x}" ]; then export T3CODE_SHIM_PRIOR_T3CODE_HOME="$T3CODE_HOME"; else export T3CODE_SHIM_UNSET_T3CODE_HOME=1; fi',
      `export T3CODE_HOME=${shellWord(input.baseDir)}`,
      // The desktop launcher may be unavailable. Like it, let heavy restore the caller's flag.
      ...(process.versions.electron
        ? [
            "unset T3CODE_SHIM_PRIOR_ELECTRON_RUN_AS_NODE T3CODE_SHIM_UNSET_ELECTRON_RUN_AS_NODE",
            'if [ "${ELECTRON_RUN_AS_NODE+x}" ]; then export T3CODE_SHIM_PRIOR_ELECTRON_RUN_AS_NODE="$ELECTRON_RUN_AS_NODE"; else export T3CODE_SHIM_UNSET_ELECTRON_RUN_AS_NODE=1; fi',
            "export ELECTRON_RUN_AS_NODE=1",
          ]
        : []),
      `exec ${shellWord(node)} ${shellWord(path.resolve(entry))} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  yield* fs.rename(script, launcher);
  env.T3CODE_CLI_PATH = launcher;
}, Effect.scoped);

/**
 * The launcher a person can type to run this install when `sshcode` is not on
 * PATH: the desktop app's `sshcode` shim, which the app and the shim itself name in
 * `T3CODE_CLI_PATH`, or a standalone binary's own path. Servers started with Node install a launcher in their state directory.
 */
const resolveInstallLauncher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const shim = (yield* HostProcess.Environment).T3CODE_CLI_PATH?.trim();
  if (shim && (yield* fs.exists(shim).pipe(Effect.orElseSucceed(() => false)))) {
    return Option.some(shim);
  }
  return (yield* HostProcess.IsExecutable)
    ? Option.some(yield* HostProcess.ExecutablePath)
    : Option.none<string>();
});

/**
 * `sshcode <subcommand>` for a person to run on this host: `sshcode` when it is on PATH,
 * or else the absolute path of the launcher for this install, such as the one the
 * desktop app installs.
 */
export const resolveHostCliCommand = (subcommand: string, preferLauncher = false) =>
  Effect.gen(function* () {
    const command = yield* resolveCliCommand(subcommand);
    if (!preferLauncher && (yield* isCommandAvailable("sshcode")))
      return { command, launcher: false };
    const launcher = yield* resolveInstallLauncher;
    return Option.isNone(launcher)
      ? { command, launcher: false }
      : { command: `${shellWord(launcher.value)} ${subcommand}`, launcher: true };
  });

/**
 * `sshcode <subcommand>` as root, for setup a person runs once on the host. `sudo`
 * resets PATH on most distributions, which drops a user-installed Node (nvm,
 * fnm, a tarball) and with it a global `sshcode`, so the command carries
 * PATH through unless Node is on root's PATH too. An absolute launcher needs
 * neither.
 */
export const resolveRootCliCommand = (subcommand: string) =>
  Effect.gen(function* () {
    const { command, launcher } = yield* resolveHostCliCommand(subcommand);
    if (launcher) return `sudo ${command}`;
    const executablePath = yield* HostProcess.ExecutablePath;
    const systemNode = ROOT_PATH_DIRECTORIES.some((directory) =>
      executablePath.startsWith(`${directory}/`),
    );
    return systemNode ? `sudo ${command}` : `sudo env "PATH=$PATH" ${command}`;
  });

/** Debian and Ubuntu's sudo `secure_path`, minus snap. */
const ROOT_PATH_DIRECTORIES = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];
