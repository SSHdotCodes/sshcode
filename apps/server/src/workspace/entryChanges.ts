// @effect-diagnostics nodeBuiltinImport:off
/**
 * Creates, renames, copies and deletes files and folders of a project.
 *
 * Nothing here writes over an entry that is already there, and nothing is destroyed: a deleted
 * entry moves into the server's own folder, from where Undo moves it back. All paths are real
 * paths, except that the last name may be a link, which is then changed itself.
 */
import type { ProjectChangeEntryFailure } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { diskFiles as NodeFSP } from "./diskFiles.ts";
import { renameExclusive } from "./renameExclusive.ts";

export class EntryChangeRefused extends Error {
  readonly failure: ProjectChangeEntryFailure;
  constructor(failure: ProjectChangeEntryFailure) {
    super(failure);
    this.failure = failure;
  }
}

/** How long a deleted entry can be put back. */
const DELETED_ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DELETED_ENTRY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const statEntry = (entry: string) =>
  NodeFSP.lstat(entry).catch((error: unknown) => {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return null;
    throw error;
  });

// A Mac can ignore format characters when matching file names.
export const isGitDataName = (name: string) =>
  name.replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase() === ".git";

/**
 * A folder can contain another disk, or a worktree or submodule: a `.git` file that names a place
 * elsewhere, which names this one. The other end of a linked worktree lives in .git/worktrees.
 * An ordinary clone has all of its own and goes along.
 */
async function checkTree(source: string) {
  const entry = await statEntry(source);
  if (!entry) throw new EntryChangeRefused("gone");
  if (!entry.isDirectory()) return entry;
  // A bind mount can have the same device as its parent.
  if (HostProcess.Platform.defaultValue() === "linux") {
    const mounts = await NodeFSP.readFile("/proc/self/mountinfo", "utf8");
    for (const line of mounts.split("\n")) {
      const mount = line
        .split(" ")[4]
        ?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
      if (mount === source || mount?.startsWith(source + NodePath.sep))
        throw new EntryChangeRefused("failed");
    }
  }
  const parent = await NodeFSP.stat(NodePath.dirname(source));
  const scan = async (folder: string) => {
    const info = await NodeFSP.lstat(folder);
    if (!info.isDirectory() || info.dev !== parent.dev) throw new EntryChangeRefused("failed");
    const worktrees =
      NodePath.basename(folder).toLowerCase() === "worktrees" &&
      isGitDataName(NodePath.basename(NodePath.dirname(folder)));
    for await (const child of await NodeFSP.opendir(folder)) {
      if ((worktrees && child.isDirectory()) || (isGitDataName(child.name) && !child.isDirectory()))
        throw new EntryChangeRefused("git_data");
      if (child.isDirectory()) await scan(NodePath.join(folder, child.name));
    }
  };
  await scan(source);
  return entry;
}

/** A copy up to this size is always tried. */
const SMALL_COPY_BYTES = 16 * 1024 * 1024;
/** What a larger one leaves free for everything else that writes to the disk, as the chats do. */
const ROOM_LEFT_BYTES = 2 * 1024 * 1024 * 1024;

/** Gives up before a copy that would fill the disk. */
async function checkRoom(source: string, folder: string, moving: boolean) {
  const original = new Map<string, NodeFS.BigIntStats>();
  const free = await NodeFSP.statfs(folder).then(
    (disk) => disk.bavail * disk.bsize,
    // A disk that does not say how much is free must not stop anything.
    () => Number.POSITIVE_INFINITY,
  );
  let size = 0;
  const add = async (entry: string) => {
    const info = await NodeFSP.lstat(entry, { bigint: true });
    size += Number(info.size);
    // A move to another disk cannot preserve aliases, and removing the first
    // name changes the inode of the others while cleanup is in progress.
    if (moving && !info.isDirectory() && info.nlink > 1n)
      throw new Error("Cannot move a hard link to another disk.");
    if (moving) original.set(entry, info);
    if (size > SMALL_COPY_BYTES && size > free - ROOM_LEFT_BYTES)
      throw new Error("A copy does not fit on the disk.");
    if (info.isDirectory())
      for (const name of await NodeFSP.readdir(entry)) await add(NodePath.join(entry, name));
  };
  await add(source);
  return original;
}

const isTaken = (error: unknown) =>
  codeOf(error) === "EEXIST" || codeOf(error) === "ERR_FS_CP_EEXIST";

async function checkOriginal(entry: string, before: NodeFS.BigIntStats) {
  const now = await NodeFSP.lstat(entry, { bigint: true });
  if (now.dev !== before.dev || now.ino !== before.ino || now.ctimeNs !== before.ctimeNs)
    throw new Error("The source changed while it was being copied.");
}

/** Only a complete copy takes the requested name. Cleanup never removes that name. */
async function copyEntry(source: string, target: string, moving = false) {
  const parent = NodePath.dirname(target);
  const original = await checkRoom(source, parent, moving);
  const stage = await NodeFSP.mkdtemp(NodePath.join(parent, ".sshcode-copy-"));
  const copy = NodePath.join(stage, "entry");
  try {
    await NodeFSP.cp(source, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
    });
    for (const [name, info] of original) await checkOriginal(name, info);
    await renameExclusive(copy, target);
  } finally {
    await NodeFSP.rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
  if (!moving) return;

  const root = original.get(source)!;
  await checkOriginal(source, root);
  if (!root.isDirectory()) return NodeFSP.unlink(source);

  // Only after publication, take the folder out of the project in one rename.
  // A stopped cleanup must not leave half the original or cost the user Undo.
  const retired = NodePath.join(
    NodePath.dirname(source),
    `.sshcode-moved-${NodeCrypto.randomUUID()}`,
  );
  await renameExclusive(source, retired);
  try {
    // The rename changes the folder's ctime, but not its contents or the files in it.
    const moved = await NodeFSP.lstat(retired, { bigint: true });
    if (moved.dev !== root.dev || moved.ino !== root.ino || moved.mtimeNs !== root.mtimeNs)
      throw new Error("The folder changed during the move.");
    original.set(source, moved);
    for (const [name, info] of original)
      await checkOriginal(NodePath.join(retired, NodePath.relative(source, name)), info);
  } catch (error) {
    await renameExclusive(retired, source);
    throw error;
  }

  // A writer can still have an open file in the old folder. Leave new or
  // changed files there, even when they prevent removing the folder.
  const removeCopied = async (name: string, oldName: string) => {
    const before = original.get(oldName);
    if (!before) return;
    await checkOriginal(name, before);
    if (!before.isDirectory()) return NodeFSP.unlink(name);
    for (const child of await NodeFSP.readdir(name))
      await removeCopied(NodePath.join(name, child), NodePath.join(oldName, child));
    await NodeFSP.rmdir(name);
  };
  await removeCopied(retired, source).catch(() => undefined);
}

/** Moves to a free name, also onto another disk. */
async function relocate(source: string, target: string) {
  try {
    await renameExclusive(source, target);
  } catch (error) {
    if (isTaken(error)) throw new EntryChangeRefused("exists");
    if (codeOf(error) !== "EXDEV") throw error;
    await copyEntry(source, target, true).catch((cause: unknown) => {
      throw isTaken(cause) ? new EntryChangeRefused("exists") : cause;
    });
  }
}

const makeParent = (entry: string) => NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });

export async function createEntry(target: string, kind: "file" | "directory") {
  await makeParent(target);
  try {
    if (kind === "directory") await NodeFSP.mkdir(target);
    else await (await NodeFSP.open(target, "wx")).close();
  } catch (error) {
    throw isTaken(error) ? new EntryChangeRefused("exists") : error;
  }
}

export async function moveEntry(source: string, target: string) {
  const entry = await checkTree(source);
  if (source === target) return;
  if (entry.isDirectory() && target.startsWith(source + NodePath.sep))
    throw new EntryChangeRefused("inside_itself");
  const taken = await statEntry(target);
  // Where upper and lower case are the same name, "readme.md" is in the way of "README.md".
  const onlyRespelled =
    taken?.ino === entry.ino &&
    taken.dev === entry.dev &&
    source.normalize("NFC").toLowerCase() === target.normalize("NFC").toLowerCase();
  if (taken && !onlyRespelled) throw new EntryChangeRefused("exists");
  await makeParent(target);
  await relocate(source, target);
}

/** Gives the path of the copy, named as Finder does: "notes copy.md", then "notes copy 2.md". */
export async function duplicateEntry(source: string) {
  const entry = await checkTree(source);
  const { dir, base } = NodePath.parse(source);
  const { name, ext } = entry.isDirectory() ? { name: base, ext: "" } : NodePath.parse(base);
  for (let number = 1; ; number += 1) {
    const target = NodePath.join(dir, `${name} copy${number === 1 ? "" : ` ${number}`}${ext}`);
    if (await statEntry(target)) continue;
    try {
      await copyEntry(source, target);
      return target;
    } catch (error) {
      if (!isTaken(error)) throw error;
    }
  }
}

/** What a deleted entry was, so that only its own project can take it back. */
interface DeletedEntry {
  readonly root: string;
  readonly path: string;
}

export async function deleteEntry(
  deletedDir: string,
  id: string,
  source: string,
  about: DeletedEntry,
) {
  if (!DELETED_ENTRY_ID.test(id)) throw new EntryChangeRefused("failed");
  await checkTree(source);
  const held = NodePath.join(deletedDir, id);
  await NodeFSP.mkdir(deletedDir, { recursive: true, mode: 0o700 });
  // An id that is in use keeps what it has.
  await NodeFSP.mkdir(held, { mode: 0o700 });
  const entry = NodePath.join(held, "entry");
  try {
    await NodeFSP.writeFile(NodePath.join(held, "about.json"), JSON.stringify(about));
    await relocate(source, entry);
  } catch (error) {
    // An entry that is still here could not be put back whole, and this is all of it.
    if ((await statEntry(entry).catch(() => true)) === null)
      await NodeFSP.rm(held, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function restoreEntry(
  deletedDir: string,
  id: string,
  target: string,
  about: DeletedEntry,
) {
  if (!DELETED_ENTRY_ID.test(id)) throw new EntryChangeRefused("gone");
  const held = NodePath.join(deletedDir, id);
  const entry = NodePath.join(held, "entry");
  const was = await NodeFSP.readFile(NodePath.join(held, "about.json"), "utf8").then(
    (text) => JSON.parse(text) as DeletedEntry,
    (error: unknown) => {
      // Only a missing record should make the window forget Undo.
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    },
  );
  if (was?.root !== about.root || was.path !== about.path || !(await statEntry(entry)))
    throw new EntryChangeRefused("gone");
  if (await statEntry(target)) throw new EntryChangeRefused("exists");
  await makeParent(target);
  await relocate(entry, target);
  await NodeFSP.unlink(NodePath.join(held, "about.json")).catch(() => undefined);
  await NodeFSP.rmdir(held).catch(() => undefined);
}

/** Deleted entries take room until then. */
export async function forgetOldDeletedEntries(deletedDir: string, now: number) {
  const ids = await NodeFSP.readdir(deletedDir).catch(() => []);
  for (const id of ids) {
    if (!DELETED_ENTRY_ID.test(id)) continue;
    const held = NodePath.join(deletedDir, id);
    const info = await statEntry(held).catch(() => null);
    if (!info?.isDirectory() || now - info.mtimeMs <= DELETED_ENTRY_MAX_AGE_MS) continue;
    try {
      // A UUID alone is not evidence that this is one of our deletions.
      const note = NodePath.join(held, "about.json");
      if (!(await statEntry(note))?.isFile()) continue;
      const about = JSON.parse(await NodeFSP.readFile(note, "utf8")) as DeletedEntry;
      if (typeof about.root !== "string" || typeof about.path !== "string") continue;
      await checkTree(held);
      await NodeFSP.rm(NodePath.join(held, "entry"), { recursive: true, force: true });
      await NodeFSP.unlink(note);
      await NodeFSP.rmdir(held);
    } catch {
      // Leave anything we cannot identify or safely remove for the next pass.
    }
  }
}
