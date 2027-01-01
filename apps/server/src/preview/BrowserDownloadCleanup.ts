// @effect-diagnostics nodeBuiltinImport:off -- browser downloads use Node filesystem identities.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { removeFolder } from "../workspace/folderRemoval.ts";

/**
 * Download metadata is process-local, so a previous runtime cannot offer these files again.
 * A folder that cannot be deleted never keeps the others: the first such error comes at the end.
 */
export async function sweepCrashDownloads(directory: string): Promise<void> {
  const root = await NodeFSP.lstat(directory).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (root === null || !root.isDirectory() || root.isSymbolicLink()) return;
  const failures: Array<unknown> = [];
  const sweep = async (target: string) => {
    const previous = await NodeFSP.lstat(target);
    if (!previous.isDirectory() || previous.isSymbolicLink()) return;
    const currentRoot = await NodeFSP.lstat(directory);
    const current = await NodeFSP.lstat(target);
    if (
      currentRoot.ino !== root.ino ||
      currentRoot.dev !== root.dev ||
      currentRoot.isSymbolicLink() ||
      current.ino !== previous.ino ||
      current.dev !== previous.dev ||
      current.isSymbolicLink()
    )
      return;
    await removeFolder(target);
  };
  for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    await sweep(NodePath.join(directory, entry.name)).catch((error) => failures.push(error));
  }
  if (failures.length > 0) throw failures[0];
}
