// @effect-diagnostics nodeBuiltinImport:off -- Check directory identities and Git registrations before removal.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as SpawnLauncher from "../process/SpawnLauncher.ts";
import { walkOwnFolder } from "../retention/checkoutUse.ts";
import { diskFiles } from "./diskFiles.ts";

/** Both system commands normally answer from memory. */
const PROGRAM_TIMEOUT_MS = 10_000;

/** What a program of the system prints. */
export const programOutput = (file: string, args: ReadonlyArray<string>) =>
  new Promise<string>((resolve, reject) => {
    const child = SpawnLauncher.spawn(file, args, {
      stdio: ["ignore", "pipe", "ignore"],
      signal: AbortSignal.timeout(PROGRAM_TIMEOUT_MS),
    });
    let text = "";
    child.stdout?.setEncoding("utf8").on("data", (part: string) => (text += part));
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve(text) : reject(new Error(`${file} stopped with code ${code}.`)),
    );
  });

/** Why a folder has to stay, in words that go after "because". */
export class FolderStays extends Error {}

/**
 * Git empties a disk mounted inside a worktree like any other folder. A bind mount can even have the
 * device number of its parent.
 */
export const checkFolderMounts = async (folder: string) => {
  const platform = HostProcess.Platform.defaultValue();
  if (platform !== "linux" && platform !== "darwin") return;
  const root = await diskFiles.realpath(folder);
  let mounted: boolean;
  if (platform === "darwin") {
    // "/dev/disk4s1 on /Users/me/a folder (apfs, local)", in whatever letter case it was mounted with.
    const fold = (text: string) => text.normalize("NFC").toLowerCase();
    const mounts = fold(await programOutput("/sbin/mount", []));
    mounted = [`${root}/`, `${root} (`].some((place) => mounts.includes(` on ${fold(place)}`));
  } else {
    const mounts = await diskFiles.readFile("/proc/self/mountinfo", "utf8");
    mounted = mounts.split("\n").some((line) => {
      const mount = line
        .split(" ")[4]
        ?.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 8)));
      return mount === root || mount?.startsWith(root + NodePath.sep);
    });
  }
  if (mounted) throw new FolderStays("another disk or folder is mounted inside it");
};

const missing = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT";
const existing = (folder: string) =>
  diskFiles.lstat(folder).catch((cause: unknown) => {
    if (!missing(cause)) throw cause;
    return null;
  });

async function walkFolder(
  folder: string,
  remove: boolean,
  options: {
    /** A Git checkout or repository is somebody's work, and not debris. */
    readonly keepRepository?: boolean;
    readonly checkout?: { dev: number; ino: number; before: number };
  } = {},
) {
  if (!NodePath.isAbsolute(folder) || NodePath.resolve(folder) !== folder)
    throw new Error("Expected an absolute folder path.");
  const root = await existing(folder);
  if (root === null) return;
  const { checkout } = options;
  if (checkout && (root.dev !== checkout.dev || root.ino !== checkout.ino))
    throw new Error("The checkout was replaced.");
  if (!root.isDirectory() || NodePath.dirname(folder) === folder)
    throw new Error("Expected a folder of our own.");
  // On a Mac every mounted folder has a device number of its own, which the walk looks at.
  if (HostProcess.Platform.defaultValue() === "linux") await checkFolderMounts(folder);
  if (options.keepRepository !== false) {
    // An interrupted removal may leave a gitfile. A repository with its own history is never debris.
    const data = await existing(NodePath.join(folder, ".git"));
    if (data) {
      const registration = await worktreeRegistration(folder);
      if (!registration || (await existing(registration)))
        throw new Error("The folder is still a Git checkout.");
    }
    if (
      (await existing(NodePath.join(folder, "HEAD")))?.isFile() &&
      (await existing(NodePath.join(folder, "objects")))?.isDirectory()
    )
      throw new Error("The folder is a bare repository.");
  }
  if (HostProcess.Platform.defaultValue() === "win32") {
    // No O_DIRECTORY or POSIX directory modes here.
    if (remove) await diskFiles.rm(folder, { recursive: true, force: true });
    return;
  }
  const target = await diskFiles.realpath(folder);
  const walked = await Effect.runPromise(
    Effect.result(
      walkOwnFolder({
        target,
        dev: root.dev,
        ino: root.ino,
        remove,
        ...(checkout ? { before: checkout.before } : {}),
      }),
    ),
  );
  if (walked._tag === "Failure") throw walked.failure.cause;
}

/** Lets the owner write in read-only directories such as Go's module cache. */
export const openFolders = (folder: string) => walkFolder(folder, false);

/** For disposable folders the server made itself. Refuses a Git checkout or repository. */
export const removeFolder = (folder: string) => walkFolder(folder, true);

/** The same for a folder given to an agent as scratch space, where it may have started a repository. */
export const removeScratchFolder = (folder: string) =>
  walkFolder(folder, true, { keepRepository: false });

export async function worktreeRegistration(folder: string) {
  const link = NodePath.join(folder, ".git");
  const info = await diskFiles.lstat(link);
  if (!info.isFile() || info.size > 8192) return null;
  const contents = await diskFiles.readFile(link, "utf8");
  if (!contents.startsWith("gitdir: ")) return null;
  const dir = NodePath.resolve(folder, contents.slice("gitdir: ".length).trimEnd());
  if (NodePath.basename(NodePath.dirname(dir)) !== "worktrees") return null;
  return dir;
}

/**
 * Git gives up at the first thing it cannot delete, such as a read-only directory or a file locked in
 * Finder, and forgets the worktree even though most of its files can remain.
 * A diagnostic alone proves nothing: names can include newlines and Git accepts path suffixes.
 * Only finish this particular removal if its registration actually disappeared.
 */
export async function prepareCheckoutRemoval(folder: string) {
  const skip = async () => false;
  const root = await existing(folder);
  if (root === null) return skip;
  if (root.isSymbolicLink()) throw new FolderStays("it is only a link to another folder");
  await checkFolderMounts(folder);
  if (!root.isDirectory() || HostProcess.Platform.defaultValue() === "win32") return skip;
  const registration = await worktreeRegistration(folder).catch(() => null);
  if (registration === null || !(await existing(registration))?.isDirectory()) return skip;
  // Git names the folder as it is without links in the path, such as a Mac's /tmp.
  const names = [folder, await diskFiles.realpath(folder)];
  const before = performance.timeOrigin + performance.now();
  return async (result: { readonly stderr: string; readonly exitCode: number | null }) => {
    const said = result.stderr.trimEnd();
    if (
      result.exitCode !== 255 ||
      !names.some((name) => {
        const failed = `error: failed to delete '${name}': `;
        return said.startsWith(failed) && !said.slice(failed.length).includes("\n");
      })
    )
      return false;
    if (await existing(registration)) return false;
    await walkFolder(folder, true, { checkout: { dev: root.dev, ino: root.ino, before } });
    return true;
  };
}
