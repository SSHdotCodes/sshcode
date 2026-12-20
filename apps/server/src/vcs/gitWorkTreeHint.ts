import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * Whether git could find a work tree at `cwd`. False only when neither the folder git starts
 * from (its real path) nor any parent holds a `.git` entry and no `GIT_DIR` points elsewhere,
 * so a periodic check of a folder that is not a repository costs a few stats instead of a git
 * process. Any doubt answers true.
 */
export const mayBeInGitWorkTree = Effect.fnUntraced(function* (cwd: string) {
  const env = yield* HostProcess.Environment;
  if (env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* fileSystem.realPath(cwd).pipe(Effect.option);
  if (real._tag === "None") return true;
  for (let folder = real.value; ; folder = path.dirname(folder)) {
    const found = yield* fileSystem
      .exists(path.join(folder, ".git"))
      .pipe(Effect.orElseSucceed(() => true));
    if (found) return true;
    if (path.dirname(folder) === folder) return false;
  }
});
