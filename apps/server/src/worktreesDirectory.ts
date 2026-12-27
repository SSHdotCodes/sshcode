// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's realPath keeps the caller's letter case and FileSystem lacks statfs.
import * as NodeFSP from "node:fs/promises";

import type * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

export const WARM_WORKTREES_DIRECTORY = ".warm-worktrees";
export const LEGACY_PARKED_WORKTREES_DIRECTORY = ".parked";
export const warmWorktreeRecordName = (worktreeName: string) => `${worktreeName}.pool.json`;

/**
 * On APFS, Git can skip reading unchanged directories by checking their mtimes.
 * Seed just the new index at checkout. Git's default "keep" carries the cache across
 * later commands without changing config or starting a watcher for each worktree.
 */
export const macWorktreeCacheArgs = Effect.fnUntraced(function* <E>(
  path: Path.Path,
  directory: string,
  readSetting: Effect.Effect<{ readonly exitCode: number }, E>,
) {
  const onApfs = yield* Effect.tryPromise(async () => {
    const system = await NodeFSP.statfs("/");
    let folder = path.dirname(directory);
    for (;;) {
      try {
        return (await NodeFSP.statfs(folder)).type === system.type;
      } catch (error) {
        const parent = path.dirname(folder);
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === folder) return false;
        folder = parent;
      }
    }
  }).pipe(Effect.orElseSucceed(() => false));
  if (!onApfs) return [];
  const setting = yield* Effect.option(readSetting);
  return setting._tag === "Some" && setting.value.exitCode === 1
    ? ["-c", "core.untrackedCache=true"]
    : [];
});

/** A recycled checkout keeps its original path so its installed launchers still resolve. */
export function recycledWorktreeRecordName(
  candidate: string,
  worktreesDir: string,
  path: Path.Path,
): string | null {
  const relative = path.relative(worktreesDir, candidate);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return null;
  const name = `recycled-${encodeURIComponent(relative)}.pool.json`;
  // Leave room for the sibling temporary name used by an atomic write.
  return name.length <= 230 ? name : null;
}

/**
 * The worktrees folder's real path with its on-disk letter case, as the spare pool spells it.
 * Until the folder exists this is the resolved path; the first successful lookup is remembered,
 * so callers can ask per request without a lookup per entry.
 */
export function realWorktreesDirectory(
  path: Path.Path,
  worktreesDir: string,
): Effect.Effect<string> {
  let real: string | undefined;
  return Effect.suspend(() =>
    real !== undefined
      ? Effect.succeed(real)
      : Effect.tryPromise(() => NodeFSP.realpath(worktreesDir)).pipe(
          Effect.tap((resolved) =>
            Effect.sync(() => {
              real = resolved;
            }),
          ),
          Effect.orElseSucceed(() => path.resolve(worktreesDir)),
        ),
  );
}

/**
 * pnpm writes absolute paths into its launchers. A claimed worktree stays at the same path.
 * `worktreesDir` must already be the real path (see `realWorktreesDirectory`).
 */
export function isPrivateWorktree(
  candidate: string,
  path: Path.Path,
  fs: FileSystem.FileSystem,
  worktreesDir: string,
): Effect.Effect<boolean> {
  const directory = path.dirname(candidate);
  if (
    path.basename(candidate) === LEGACY_PARKED_WORKTREES_DIRECTORY ||
    path.basename(directory) === LEGACY_PARKED_WORKTREES_DIRECTORY
  )
    return Effect.succeed(true);
  const marker =
    path.basename(directory) === WARM_WORKTREES_DIRECTORY
      ? path.join(directory, warmWorktreeRecordName(path.basename(candidate)))
      : (() => {
          const name = recycledWorktreeRecordName(candidate, worktreesDir, path);
          return name === null ? null : path.join(worktreesDir, WARM_WORKTREES_DIRECTORY, name);
        })();
  return marker === null
    ? Effect.succeed(false)
    : fs.exists(marker).pipe(Effect.orElseSucceed(() => true));
}

/**
 * Directory new worktrees are created under: the `worktreesDirectory`
 * setting (`~` expands to `home`), or `defaultDir` (`<SSHCode home>/worktrees`)
 * when it is empty. Null when
 * the setting is not an absolute path on this machine, such as `D:\worktrees`
 * configured for a Windows server and synced to a Linux one, or when it is a
 * filesystem root, which would make every path on that drive look managed.
 */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

/** Every directory that holds T3-managed worktrees on this machine. */
export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const directories = new Set([defaultDir]);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, defaultDir, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}
