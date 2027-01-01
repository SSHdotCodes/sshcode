// @effect-diagnostics nodeBuiltinImport:off -- Hold the checkout receipt open and verify directory identities.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  checkFolderMounts,
  programOutput,
  removeFolder,
  worktreeRegistration,
} from "../workspace/folderRemoval.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { scanFolderUse } from "./checkoutUse.ts";

const OWN_CHECKOUT = /^(?:\.merge-task|review-guide)-[A-Za-z0-9]{6}$/u;
const RECEIPT = ".sshcode-temporary-checkout";
/** Finder leaves it in every folder somebody looks at, such as to see what fills the disk. */
const FINDER_FILE = ".DS_Store";
export const UNFINISHED_CHECKOUT_AGE = Duration.days(1);

/** Two folders are the same only with the same number on the same disk. */
async function identity(folder: string) {
  const info = await NodeFSP.lstat(folder, { bigint: true });
  if (!info.isDirectory() || (process.getuid && Number(info.uid) !== process.getuid())) return null;
  // A Mac never gives a number to a second folder, and moves the birth back with an older change.
  const born = HostProcess.Platform.defaultValue() === "darwin" ? "" : info.birthtimeNs;
  return { disk: info.dev, folder: `${info.ino}:${born}` };
}

/** A Mac is named after the network it is in, so its name says nothing a day later. */
const computer = async () => {
  if (HostProcess.Platform.defaultValue() !== "darwin") return NodeOS.hostname();
  const text = await programOutput("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
  return /"IOPlatformUUID" = "([^"]+)"/u.exec(text)?.[1] ?? NodeOS.hostname();
};

async function owner(folder: string) {
  const parent = await identity(folder);
  const child = await identity(NodePath.join(folder, "checkout"));
  // A disk gets another number when it is connected again or the computer restarts.
  return parent && child
    ? JSON.stringify([await computer().catch(NodeOS.hostname), parent.folder, child.folder])
    : null;
}

/**
 * A configured worktrees directory can also hold a user's own projects. Bind a receipt to both
 * directories before Git starts. Keep it open throughout the job so another server's process scan
 * sees it even between commands or while a review guide waits for the model.
 */
export const makeTemporaryCheckout = Effect.fn("makeTemporaryCheckout")(function* (
  folder: string,
  commit: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(NodePath.join(folder, "checkout"));
  const receipt = yield* Effect.acquireRelease(
    Effect.tryPromise(() => NodeFSP.open(NodePath.join(folder, RECEIPT), "wx", 0o600)),
    (handle) => Effect.promise(() => handle.close()),
  );
  yield* Effect.tryPromise(async () => {
    const stamp = await owner(folder);
    if (stamp === null) throw new Error("The checkout folder changed.");
    await receipt.writeFile(`${stamp}\n${commit}`);
  });
});

const recordedCommit = async (folder: string, before: number) => {
  const info = await NodeFSP.lstat(folder);
  if (!info.isDirectory() || info.mtimeMs > before) return null;
  const names = (await NodeFSP.readdir(folder)).filter((name) => name !== FINDER_FILE);
  if (names.length !== 2 || !names.includes(RECEIPT) || !names.includes("checkout")) return null;
  const receipt = NodePath.join(folder, RECEIPT);
  const file = await NodeFSP.lstat(receipt);
  if (!file.isFile() || file.size > 1024 || (process.getuid && file.uid !== process.getuid()))
    return null;
  const [stamp, commit] = (await NodeFSP.readFile(receipt, "utf8")).split("\n");
  return commit && (await owner(folder)) === stamp ? commit : null;
};

const ifPresent = <T>(read: Promise<T>) =>
  read.catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return null;
  });

/** A check may have moved its checkout, changed HEAD or put a new project at the old path. */
export const finishTemporaryCheckout = Effect.fnUntraced(function* <A, E, R>(
  folder: string,
  commit: string,
  unregister: (registration: string, initializing: boolean) => Effect.Effect<A, E, R>,
) {
  const parent = yield* Effect.tryPromise(() => identity(folder));
  if (!parent || (yield* Effect.tryPromise(() => recordedCommit(folder, Infinity))) !== commit)
    return false;
  yield* Effect.tryPromise(() => checkFolderMounts(folder));
  const checkout = NodePath.join(folder, "checkout");
  const registration = yield* Effect.tryPromise(() => ifPresent(worktreeRegistration(checkout)));
  if (!registration) {
    // Killed before Git got started. Only an empty directory may go without a worktree link.
    yield* Effect.tryPromise(() => NodeFSP.rmdir(checkout));
  } else if (yield* Effect.tryPromise(() => ifPresent(NodeFSP.lstat(registration)))) {
    // Git itself marks a checkout "initializing" while it populates the files. Respect any other lock.
    const lock = yield* Effect.tryPromise(() =>
      ifPresent(NodeFSP.readFile(NodePath.join(registration, "locked"), "utf8")),
    );
    if (lock !== null && lock.trim() !== "initializing") return false;
    const head = yield* Effect.tryPromise(() =>
      NodeFSP.readFile(NodePath.join(registration, "HEAD"), "utf8"),
    );
    if (head.trim() !== commit) return false;
    yield* unregister(registration, lock !== null);
    if (yield* Effect.tryPromise(() => ifPresent(NodeFSP.lstat(registration)))) return false;
  }
  // Never recursively remove the parent or delete a registered checkout Git refused to remove.
  return yield* Effect.tryPromise(async () => {
    if ((await recordedCommit(folder, Infinity)) === commit) await removeFolder(checkout);
    const current = await identity(folder);
    if (current?.disk !== parent.disk || current.folder !== parent.folder) return false;
    await NodeFSP.unlink(NodePath.join(folder, RECEIPT));
    await NodeFSP.rm(NodePath.join(folder, FINDER_FILE), { force: true });
    await NodeFSP.rmdir(folder);
    return true;
  });
});

/** Only marked, unused checkouts whose server is gone qualify for forced removal. */
export const clearUnfinishedCheckouts = Effect.fn("clearUnfinishedCheckouts")(function* <E>(
  worktreesDirectories: ReadonlyArray<string>,
  inUse: (folder: string) => Effect.Effect<boolean, E>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(UNFINISHED_CHECKOUT_AGE);
  const candidates: string[] = [];
  for (const directory of worktreesDirectories) {
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    for (const name of names) {
      if (!OWN_CHECKOUT.test(name)) continue;
      const folder = path.join(directory, name);
      if (
        yield* Effect.tryPromise(() => recordedCommit(folder, before)).pipe(
          Effect.orElseSucceed(() => null),
        )
      )
        candidates.push(folder);
    }
  }
  if (candidates.length === 0) return 0;
  const busy = yield* scanFolderUse(candidates.map((folder) => ({ directories: [folder] }))).pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not check for running merge checks or reviews").pipe(Effect.as([])),
    ),
  );
  let removed = 0;
  let failed = 0;
  const clear = Effect.fnUntraced(function* (folder: string) {
    if (yield* inUse(folder)) return;
    const expected = yield* Effect.tryPromise(() => recordedCommit(folder, before));
    if (!expected) return;
    const checkout = path.join(folder, "checkout");
    const cleared = yield* finishTemporaryCheckout(folder, expected, (registration, initializing) =>
      git.execute({
        operation: "UnfinishedCheckouts.remove",
        cwd: path.dirname(path.dirname(registration)),
        args: ["worktree", "remove", "--force", ...(initializing ? ["--force"] : []), checkout],
        allowNonZeroExit: true,
        timeoutMs: 300_000,
      }),
    );
    if (!cleared) return;
    removed += 1;
  });
  for (const [index, folder] of candidates.entries()) {
    if (busy[index] !== null) continue;
    yield* clear(folder).pipe(Effect.catch(() => Effect.sync(() => failed++)));
  }
  if (failed > 0) yield* Effect.logWarning("Could not remove some abandoned checkouts", { failed });
  if (removed > 0) yield* Effect.logInfo("Removed checkouts that were left behind", { removed });
  return removed;
});
