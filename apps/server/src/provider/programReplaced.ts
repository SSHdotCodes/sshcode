// @effect-diagnostics nodeBuiltinImport:off -- Links in /proc end in " (deleted)", which is no path.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DELETED = " (deleted)";

const orElse = <A>(read: () => A, missing: A): A => {
  try {
    return read();
  } catch {
    return missing;
  }
};

/** The file `pid` runs, or a child of it when `pid` is only a launcher, as with npm's. */
const linuxProgram = (pid: number, isProgram: (path: string) => boolean) => {
  const fileOf = (id: string | number) => orElse(() => NodeFS.readlinkSync(`/proc/${id}/exe`), "");
  const own = fileOf(pid);
  if (isProgram(own)) return own;
  return orElse(() => NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8"), "")
    .split(" ")
    .filter(Boolean)
    .map(fileOf)
    .find(isProgram);
};

/** The same on macOS, by process group. The inode is the running file's, also once it is gone. */
const macProgram = (
  pid: number,
  isProgram: (path: string) => boolean,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  spawner
    .string(
      ChildProcess.make("/bin/sh", [
        "-c",
        // lsof closes every possible fd first. The locale keeps other letters in a path readable.
        'ulimit -n 256 2>/dev/null; LC_ALL=en_US.UTF-8 exec /usr/sbin/lsof "$@"',
        "lsof",
        "-nPwa",
        `-g${pid}`,
        "-dtxt",
        "-Fin",
      ]),
    )
    .pipe(
      Effect.timeout("2 seconds"),
      Effect.map((output) => {
        let inode = "";
        for (const line of output.split("\n")) {
          if (line.startsWith("i")) inode = line.slice(1);
          else if (line.startsWith("n") && isProgram(line.slice(1)))
            return { path: line.slice(1), inode };
        }
        return undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );

/**
 * Whether the file of the running program `pid` was deleted or replaced, as an update from
 * outside does. The program runs on, but no longer finds the helpers that came with it.
 * `name` starts its file name. Always false on Windows, which keeps the file of a running program.
 */
export const make = Effect.fnUntraced(function* (
  pid: number,
  name: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const isProgram = (path: string) => NodePath.posix.basename(path).startsWith(name);
  if (platform === "linux")
    return Effect.sync(() => linuxProgram(pid, isProgram)?.endsWith(DELETED) ?? false);
  if (platform !== "darwin") return Effect.succeed(false);
  const running = yield* Effect.cached(macProgram(pid, isProgram, spawner));
  return running.pipe(
    Effect.flatMap((program) =>
      program === undefined
        ? Effect.succeed(false)
        : Effect.promise(() =>
            NodeFSP.stat(program.path).then(
              ({ ino }) => String(ino) !== program.inode,
              (error: NodeJS.ErrnoException) => error.code === "ENOENT",
            ),
          ),
    ),
  );
});
