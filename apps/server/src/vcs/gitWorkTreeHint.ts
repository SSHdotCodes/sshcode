import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// After Git rejected a checkout, a dangling worktree pointer is still a
// negative answer. The pointer can stay unchanged while its target returns.
const gitEntryMayResolve = Effect.fnUntraced(function* (folder: string, entry: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fs.stat(entry);
  // Git walks past a half-created .git directory to look for a parent
  // repository. A broken gitfile instead stops that search.
  if (info.type === "Directory") return (yield* fs.exists(path.join(entry, "HEAD"))) ? true : null;
  if (info.type !== "File" || info.size > 8192) return true;
  const pointer = yield* fs.readFileString(entry);
  const target = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(pointer)?.[1];
  if (!target || target.includes("\uFFFD")) return true;
  const gitDir = path.isAbsolute(target) ? target : `${folder}${path.sep}${target}`;
  return yield* fs.exists(`${gitDir}${path.sep}HEAD`);
});

/**
 * Look for a .git entry in the real folder or an ancestor. When rechecking
 * a failed remote lookup, account for bare repos and dangling gitfiles too.
 * Any doubt leaves the decision to Git.
 */
export const mayBeInGitWorkTree = Effect.fnUntraced(function* (
  cwd: string,
  options?: { readonly recheckFailedRemote?: boolean },
) {
  const env = yield* HostProcess.Environment;
  if (env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* fileSystem.realPath(cwd).pipe(Effect.option);
  if (real._tag === "None") return true;
  for (let folder = real.value; ; folder = path.dirname(folder)) {
    const entry = path.join(folder, ".git");
    const found = yield* fileSystem.exists(entry).pipe(Effect.orElseSucceed(() => true));
    if (found) {
      if (!options?.recheckFailedRemote) return true;
      const usable = yield* gitEntryMayResolve(folder, entry).pipe(
        Effect.orElseSucceed(() => true),
      );
      if (usable !== null) return usable;
    }
    // Unlike work tree discovery, `git remote` also works in a bare repository.
    if (
      options?.recheckFailedRemote &&
      (yield* fileSystem.exists(path.join(folder, "HEAD")).pipe(Effect.orElseSucceed(() => true)))
    )
      return true;
    if (path.dirname(folder) === folder) return false;
  }
});
