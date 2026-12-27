// @effect-diagnostics nodeBuiltinImport:off - synchronous test fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

interface Entry {
  readonly path: string;
  readonly mode: number;
  /** Nothing for a folder. */
  readonly content: Buffer | undefined;
}

const readFolder = (folder: string): ReadonlyArray<Entry> =>
  NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })
    // Git's example hooks do nothing and are most of a new repository's files.
    .filter((entry) => !entry.name.endsWith(".sample"))
    .map((entry) => {
      const file = NodePath.join(entry.parentPath, entry.name);
      return {
        path: NodePath.relative(folder, file),
        mode: NodeFS.statSync(file).mode & 0o777,
        content: entry.isDirectory() ? undefined : NodeFS.readFileSync(file),
      };
    })
    // A folder before what is in it.
    .sort((a, b) => a.path.length - b.path.length);

const isGitConfig = (path: string) => path === "config" || path === NodePath.join(".git", "config");

// As Git writes a path into its config.
const inConfig = (path: string) => path.replaceAll("\\", "\\\\");

/**
 * Repositories that most tests of a file start from. `make` sets them up with Git in the empty
 * folders it is given, and really runs for the first test only: every later one gets the same
 * files written into its own folders, which costs one Git command instead of all of them. A folder
 * that is not empty is always set up for real. Addresses between the folders are adjusted.
 */
export const preparedRepos = <A, E, R>(
  make: (...folders: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) => {
  let prepared:
    | {
        readonly folders: ReadonlyArray<string>;
        readonly entries: ReadonlyArray<ReadonlyArray<Entry>>;
        readonly value: A;
      }
    | undefined;

  return Effect.fnUntraced(function* (...folders: ReadonlyArray<string>) {
    if (folders.some((folder) => NodeFS.readdirSync(folder).length > 0)) {
      return yield* make(...folders);
    }
    if (prepared === undefined) {
      const value = yield* make(...folders);
      prepared = { folders, entries: folders.map(readFolder), value };
      return value;
    }
    const first = prepared;
    folders.forEach((folder, index) => {
      for (const { path, mode, content } of first.entries[index]!) {
        const target = NodePath.join(folder, path);
        if (content === undefined) {
          NodeFS.mkdirSync(target, { mode });
        } else if (isGitConfig(path)) {
          const config = first.folders.reduce(
            (text, from, at) => text.replaceAll(inConfig(from), inConfig(folders[at]!)),
            content.toString("utf8"),
          );
          NodeFS.writeFileSync(target, config, { mode });
        } else {
          NodeFS.writeFileSync(target, content, { mode });
        }
      }
      // The index knows the first folder's files by inode and time, and would call these changed.
      const gitDir = NodePath.join(folder, ".git");
      if (NodeFS.existsSync(NodePath.join(gitDir, "index"))) {
        NodeChildProcess.execFileSync("git", ["update-index", "-q", "--refresh"], {
          cwd: folder,
          // Named, so that a GIT_DIR inherited from a hook cannot lead it to the real checkout.
          env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: folder },
        });
      }
    });
    return first.value;
  });
};
