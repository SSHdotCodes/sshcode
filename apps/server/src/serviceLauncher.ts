// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// The launcher supervises the server child for the boot service and must keep
// working across server versions, so it stays on Node built-ins with no Effect
// runtime: it is the one part of the executable that cannot depend on the
// rest of it being loadable.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { BOOT_SERVICE_LOG_FILE, trimServiceLog } from "./cloud/serviceLog.ts";
import type {
  PendingServiceUpdate,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseServiceState,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const HANDOFF_DELAY_MS = 2_000;
/**
 * How long a trial has to report prepared. Migrations and the open-time
 * `PRAGMA optimize` count toward it and scale with the database: tens of GB on
 * a cold page cache take minutes. They run synchronously on the child's main
 * thread, so it cannot report progress meanwhile. A missed window rolls back
 * the database, so the next attempt pays the same cost. Crashes are caught at
 * exit; this only bounds a trial that is alive but stuck.
 */
export const PREPARED_TIMEOUT_MS = 30 * 60_000;
const TERMINATE_GRACE_MS = 5_000;
// Keep SQLite startup and journaling from turning a full filesystem into a restart loop.
const MIN_SERVICE_START_FREE_BYTES = 64 * 1024 ** 2;
const DISK_SPACE_RETRY_MS = 30_000;
// The desktop app leaves the home for a moment when it updates itself, and must find it free again.
const STATE_DIR_LOOK_MS = 30_000;
const STATE_DIR_FREE_LOOKS = 4;
// Matches SERVER_EXIT_CODE_STATE_DIR_OWNED in contracts. The standalone
// launcher stays independent of the Effect-backed contracts package.
const STATE_DIR_OWNED_EXIT_CODE = 78;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial";

interface ManagedChild {
  readonly version: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
}

// Mirrors pinnedRuntimePaths: a runtime is an unpacked release archive whose
// executable runs on its own. Kept inline so this file stays on Node
// built-ins only.
const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const executableName = process.platform === "win32" ? "sshcode.exe" : "sshcode";
  return {
    versionDir,
    entryPath: NodePath.join(versionDir, executableName),
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

/** SQLite persists across the main file plus its WAL and shared-memory sidecars. */
const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const RESTORE_CONFLICT = "state-dir-owned-during-rollback";

const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);

const databaseBackupFile = (backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]) =>
  NodePath.join(backupDir, suffix === "" ? "database" : `database${suffix}`);

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

// Opened read-write: Windows refuses to flush a handle without write access.
async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Flushes a directory entry so a rename into it survives power loss. Windows
// has no directory fsync: the handle opens but sync fails with EPERM, and
// NTFS journals the rename on its own.
async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

function runCp(args: ReadonlyArray<string>): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile("cp", args, (error) => resolve(error === null));
  });
}

/**
 * Copies a database file as a copy-on-write clone where the filesystem has
 * them (APFS via `cp -c`, btrfs/XFS reflinks via `cp --reflink=auto`), which
 * takes no extra space and finishes instantly for a database of tens of GB.
 * Node's own clone flag is not used: on macOS `fs.copyFile` falls back to a
 * full copy. Anywhere cloning is unavailable, or `cp` fails, this is a
 * regular copy.
 */
async function copyDatabaseFile(
  source: string,
  destination: string,
  fallback: (source: string, destination: string) => Promise<void> = NodeFSP.copyFile,
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  // `cp -c` replaces the destination with a new file, which would cut a
  // hard-linked database off from its other links; copy into it instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args === undefined || !(await runCp(args))) await fallback(source, destination);
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
async function copyWithoutOpening(source: string, destination: string): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if (process.platform === "win32") return NodeFSP.copyFile(source, destination);
  if (!(await runCp([source, destination]))) throw new Error(`cp ${source} failed.`);
}

const GIB = 1024 ** 3;
/**
 * Clones share blocks, but the trial server diverges from them as it writes,
 * migrations included, so a cloned backup still needs room for that churn.
 */
const CLONED_BACKUP_MIN_HEADROOM_BYTES = GIB;
const CLONED_BACKUP_HEADROOM_FRACTION = 0.1;

/**
 * Stats of the database and its existing sidecars, following symlinks. A main
 * file that cannot be read is an error.
 */
async function statDatabaseFiles(dbPath: string): Promise<ReadonlyArray<NodeFS.Stats>> {
  const stats: Array<NodeFS.Stats> = [];
  // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
  const resolved = await NodeFSP.realpath(dbPath);
  for (const suffix of DB_FILE_SUFFIXES) {
    const stat = await NodeFSP.stat(`${resolved}${suffix}`).catch((cause: unknown) => {
      if (suffix !== "" && (cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
    if (stat !== undefined) stats.push(stat);
  }
  return stats;
}

/**
 * Whether `copyDatabaseFile` will clone the database into the backup
 * directory rather than copy it.
 * - macOS: `cp -c` clones within one APFS volume and silently copies
 *   anywhere else, so every existing database file must share the backup
 *   directory's device, whose filesystem type must match the system volume's,
 *   which is always APFS.
 * - Linux: clone each existing database file with `cp --reflink=always`,
 *   which fails instead of copying when a file cannot be reflinked (another
 *   filesystem, or a btrfs file marked No_COW), then discard the clones.
 * - Elsewhere: never.
 */
async function backupCanClone(dbPath: string, backupRoot: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  if (platform === "darwin") {
    const [backupDirectory, backupFs, systemFs] = await Promise.all([
      NodeFSP.stat(backupRoot),
      NodeFSP.statfs(backupRoot),
      NodeFSP.statfs("/"),
    ]);
    if (backupFs.type !== systemFs.type) return false;
    // A file linked from another volume is caught because `stat` follows
    // symlinks. A hard-linked file is restored by a full copy, so it needs the
    // full space.
    return (await statDatabaseFiles(dbPath)).every(
      (source) => source.dev === backupDirectory.dev && source.nlink === 1,
    );
  }
  if (platform !== "linux") return false;
  const probe = NodePath.join(backupRoot, `.clone-probe-${NodeCrypto.randomUUID()}`);
  try {
    const resolved = await NodeFSP.realpath(dbPath);
    for (const suffix of DB_FILE_SUFFIXES) {
      const source = `${resolved}${suffix}`;
      if (suffix !== "" && !(await pathExists(source))) continue;
      if (!(await runCp(["--reflink=always", source, `${probe}${suffix}`]))) return false;
    }
    return true;
  } finally {
    for (const suffix of DB_FILE_SUFFIXES) {
      await NodeFSP.rm(`${probe}${suffix}`, { force: true }).catch(() => undefined);
    }
  }
}

export interface BackupSpaceProbe {
  readonly readFreeBytes: (directory: string) => Promise<number>;
  readonly canClone: (dbPath: string, backupRoot: string) => Promise<boolean>;
}

const filesystemBackupSpaceProbe: BackupSpaceProbe = {
  readFreeBytes: async (directory) => {
    const stats = await NodeFSP.statfs(directory);
    return stats.bavail * stats.bsize;
  },
  canClone: backupCanClone,
};

/**
 * Returns a client-visible reason when the pre-update database backup cannot
 * fit, or undefined when it can. Runs before the server is stopped so a full
 * disk refuses the update instead of causing an outage and a cold restart.
 * Throws when the database or the filesystem cannot be inspected.
 */
export async function databaseBackupBlocker(
  baseDir: string,
  dbPath: string,
  probe: Partial<BackupSpaceProbe> = {},
): Promise<string | undefined> {
  const { readFreeBytes, canClone } = { ...filesystemBackupSpaceProbe, ...probe };
  const backupRoot = NodePath.join(baseDir, "runtime", "db-backup");
  await NodeFSP.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const [files, free] = await Promise.all([statDatabaseFiles(dbPath), readFreeBytes(backupRoot)]);
  const size = files.reduce((total, file) => total + file.size, 0);
  const fullCopyBytes = size * 1.05;
  if (free >= fullCopyBytes) return undefined;
  const clonedBytes = Math.max(
    CLONED_BACKUP_MIN_HEADROOM_BYTES,
    size * CLONED_BACKUP_HEADROOM_FRACTION,
  );
  const needed = (await canClone(dbPath, backupRoot)) ? clonedBytes : fullCopyBytes;
  if (free >= needed) return undefined;
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  return `Not enough free disk space to back up the database before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

// A read transaction stops another process (a `t3` CLI command) closing the database from
// checkpointing past the snapshot and deleting the WAL mid-copy. Leave out `-shm`: its backfill
// count could make SQLite trust pages the copy caught mid-checkpoint.
async function openDatabaseSnapshot(
  dbPath: string,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  // Another process opening or closing the database holds its locks briefly; wait as servers do.
  const snapshot = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    return snapshot;
  } catch (cause) {
    snapshot.close();
    // SQLITE_NOTADB: nothing SQLite can lock, so copy the files as they are.
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 26) return undefined;
    throw cause;
  }
}

// A missing sidecar may mean either "there was none" or "the backup lost recent commits".
// Record sizes with the snapshot so a restore can tell before touching any live file.
const backupSizesPath = (directory: string) => NodePath.join(directory, "file-sizes.json");

async function checkedBackupFiles(directory: string) {
  const sizes = new Map<string, number>();
  for (const suffix of DB_FILE_SUFFIXES) {
    const file = databaseBackupFile(directory, suffix);
    if (!(await pathExists(file))) continue;
    const stat = await NodeFSP.lstat(file);
    if (stat.isFile()) sizes.set(suffix, stat.size);
  }
  const record = backupSizesPath(directory);
  // Older launchers wrote no record. Even those backups must have the database itself.
  if (
    !sizes.has("") ||
    ((await pathExists(record)) &&
      (await NodeFSP.readFile(record, "utf8")) !== JSON.stringify([...sizes]))
  ) {
    throw new Error(
      `The database backup in ${directory} is incomplete. Repair it before restarting SSHCode.`,
    );
  }
  return sizes;
}

/**
 * Snapshots the database once per update before the first trial. A completed
 * backup is never overwritten because a restarted launcher may be looking at
 * database writes from an earlier attempt by the same trial.
 */
async function backupDatabaseOnce(baseDir: string, pending: PendingServiceUpdate): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) {
    await checkedBackupFiles(backupDir);
    return;
  }

  const stagingDir = `${backupDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
    const dbPath = await NodeFSP.realpath(pending.dbPath);
    const sizes = new Map<string, number>();
    const snapshot = await openDatabaseSnapshot(dbPath);
    try {
      for (const suffix of DB_FILE_SUFFIXES) {
        if (suffix === "-shm" && snapshot !== undefined) continue;
        const source = `${dbPath}${suffix}`;
        if (suffix !== "" && !(await pathExists(source))) continue;
        const destination = databaseBackupFile(stagingDir, suffix);
        await copyDatabaseFile(
          source,
          destination,
          snapshot === undefined ? undefined : copyWithoutOpening,
        );
        await syncFile(destination);
        sizes.set(suffix, (await NodeFSP.stat(destination)).size);
      }
    } finally {
      snapshot?.close();
    }
    await NodeFSP.writeFile(backupSizesPath(stagingDir), JSON.stringify([...sizes]), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), RESTORE_MARKER);

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

/** Mark rollback before changing live files so launcher recovery cannot boot a partial restore. */
async function markDatabaseRestorePending(backupDir: string): Promise<void> {
  const markerPath = NodePath.join(backupDir, RESTORE_MARKER);
  if (!(await pathExists(markerPath))) {
    const handle = await NodeFSP.open(markerPath, "wx", 0o600);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(backupDir);
  }
}

/**
 * The file a restore writes for `path`: where its symlinks lead, even when the
 * last target is missing, as after a crash between `cp -c` removing a file
 * and cloning over it.
 */
async function restoreTarget(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return await NodeFSP.realpath(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const link = await NodeFSP.readlink(current).catch((cause: unknown) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw cause;
    });
    if (link === undefined) return current;
    // Joined without normalizing: a `..` in the link must follow directory links
    // the way the filesystem does, not cancel a path segment.
    current = NodePath.isAbsolute(link)
      ? link
      : `${await NodeFSP.realpath(NodePath.dirname(current))}${NodePath.sep}${link}`;
  }
  throw new Error(`Too many symbolic links resolving ${path}.`);
}

/** Restore is retryable after any process crash while the backup directory remains. */
async function restoreDatabaseBackup(
  backupDir: string,
  pending: PendingServiceUpdate,
): Promise<void> {
  const files = await checkedBackupFiles(backupDir);
  await markDatabaseRestorePending(backupDir);
  const directories = new Set([NodePath.dirname(pending.dbPath)]);
  // SQLite keeps -wal and -shm beside the resolved database file, not beside a symlink to it.
  const mainTarget = await restoreTarget(pending.dbPath);
  for (const suffix of DB_FILE_SUFFIXES) {
    const livePath = suffix === "" ? pending.dbPath : `${mainTarget}${suffix}`;
    if (livePath !== `${pending.dbPath}${suffix}`) {
      await NodeFSP.rm(`${pending.dbPath}${suffix}`, { force: true });
    }
    const source = databaseBackupFile(backupDir, suffix);
    if (files.has(suffix)) {
      // A clone replaces its destination, so restore into the file a symlinked
      // database resolves to and keep the link itself.
      const target = await restoreTarget(livePath);
      await copyDatabaseFile(source, target);
      await syncFile(target);
      directories.add(NodePath.dirname(target));
    } else {
      await NodeFSP.rm(livePath, { force: true });
    }
  }
  for (const directory of directories) await syncDirectory(directory);
}

async function discardDatabaseBackup(baseDir: string, updateId: string): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  if (!(await pathExists(backupDir))) return;
  await NodeFSP.rm(backupDir, { recursive: true, force: true });
  await syncDirectory(NodePath.dirname(backupDir));
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  const contents = await NodeFSP.readFile(filePath, "utf8");
  const state = parseServiceState(contents);
  if (state === undefined)
    throw new Error(
      "The saved state of the SSHCode service could not be read. Install the service again.",
    );
  return state;
}

/** Durable same-directory replacement used for every runtime state transition. */
export async function writeServiceState(filePath: string, state: ServiceState): Promise<void> {
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function runtimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  try {
    const [entry, sentinel] = await Promise.all([
      NodeFSP.stat(paths.entryPath),
      NodeFSP.readFile(paths.sentinelPath, "utf8"),
    ]);
    return entry.isFile() && sentinel.trim() === version;
  } catch {
    return false;
  }
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    child.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  const force = setTimeout(() => child.kill("SIGKILL"), TERMINATE_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

// Use the server's own lock through the last restore write. Looking once would leave
// time for the desktop app to start between checking ownership and replacing the files.
async function lockForRestore(baseDir: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const lock = new DatabaseSync(NodePath.join(baseDir, "userdata", "server-owner.sqlite"));
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    return lock;
  } catch (cause) {
    lock.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

/**
 * Whether a server holds the lock described in serverOwnership.ts. Looking takes no lasting lock,
 * so it cannot keep a server out. Only a sure answer counts: a server that starts looks for itself.
 */
async function stateDirOwned(baseDir: string): Promise<boolean> {
  const { DatabaseSync } = await import("node:sqlite");
  try {
    const lock = new DatabaseSync(NodePath.join(baseDir, "userdata", "server-owner.sqlite"), {
      readOnly: true,
    });
    try {
      lock.exec("SELECT 1 FROM sqlite_schema");
      return false;
    } finally {
      lock.close();
    }
  } catch (cause) {
    return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
  }
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

export class Launcher {
  readonly #baseDir: string;
  readonly #statePath: string;
  #state: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  #stopping = false;
  #done = false;
  readonly #completion = Promise.withResolvers<void>();
  readonly #backupSpaceProbe: Partial<BackupSpaceProbe> | undefined;
  readonly #readStartFreeBytes: BackupSpaceProbe["readFreeBytes"];

  constructor(
    baseDir: string,
    state: ServiceState,
    options: {
      readonly backupSpaceProbe?: Partial<BackupSpaceProbe>;
      /** Free space checked before a server starts; separate from the update backup check. */
      readonly readStartFreeBytes?: BackupSpaceProbe["readFreeBytes"];
    } = {},
  ) {
    this.#baseDir = baseDir;
    this.#backupSpaceProbe = options.backupSpaceProbe;
    this.#readStartFreeBytes =
      options.readStartFreeBytes ?? filesystemBackupSpaceProbe.readFreeBytes;
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    this.#state = state;
  }

  async run(): Promise<void> {
    // A fresh launcher means servers are running again: any stop marker from
    // a previous explicit stop is stale and must not make a future update
    // handoff release its tunnel. Removed at once, so that a stop during
    // startup, which may come any moment from here on, keeps its own marker.
    try {
      NodeFS.rmSync(stopMarkerPath(this.#baseDir), { force: true });
    } catch {}
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      this.#enqueue(() => this.#recover());
      await this.#completion.promise;
    } finally {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    if (child !== undefined) await terminateChild(child);
    this.#completion.reject(error);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    // This must happen synchronously at signal receipt. A queued update
    // transition may already be terminating the active child, and that child
    // needs to see the marker in its shutdown finalizer. KillMode=mixed also
    // ensures systemd signals the launcher before the rest of the cgroup, and
    // launchd signals only the job's main process (this launcher), so the
    // marker lands before the child sees any signal on both platforms.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {
      // Err toward keeping the tunnel; the next link or unlink reconciles it.
    }
    if (this.#stopRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#clearTimer();
    this.#enqueue(async () => {
      // Let an update transition already in progress start its replacement
      // before this queued stop tears it down. That replacement owns the
      // pre-activation tunnel cleanup path and observes the marker above.
      this.#stopping = true;
      const child = this.#child?.process;
      this.#child = null;
      if (child !== undefined) await terminateChild(child, signal);
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  // Diagnostics are best-effort: a full log filesystem must not stop the launcher waiting for space.
  #log(line: string): void {
    try {
      process.stderr.write(line);
    } catch {}
  }

  async #serviceStartDiskSpaceBlocker(): Promise<string | undefined> {
    const databasePath =
      this.#state.update?.status === "pending"
        ? this.#state.update.dbPath
        : NodePath.join(this.#baseDir, "userdata", "statev2.sqlite");
    const resolvedDatabasePath = await restoreTarget(databasePath).catch(() => databasePath);
    const readFreeBytes = this.#readStartFreeBytes;
    const freeBytes = async (directory: string): Promise<number> => {
      try {
        return await readFreeBytes(directory);
      } catch (cause) {
        const parent = NodePath.dirname(directory);
        if ((cause as NodeJS.ErrnoException).code === "ENOENT" && parent !== directory) {
          return freeBytes(parent);
        }
        return Number.POSITIVE_INFINITY;
      }
    };
    const available = await Promise.all([
      freeBytes(this.#baseDir),
      freeBytes(NodePath.dirname(resolvedDatabasePath)),
    ]);
    const free = Math.min(...available);
    const megabytes = (bytes: number) => `${Math.floor(bytes / 1024 ** 2)} MB`;
    return free < MIN_SERVICE_START_FREE_BYTES
      ? `SSHCode needs at least ${megabytes(MIN_SERVICE_START_FREE_BYTES)} of free disk space to start, and only ${megabytes(free)} is free.`
      : undefined;
  }

  /** Waits for free space instead of starting a server that would crash and loop. */
  async #deferForDiskSpace(retry: () => Promise<void>): Promise<boolean> {
    const reason = await this.#serviceStartDiskSpaceBlocker();
    if (reason === undefined) return false;
    // A stop during the probe must not arm a retry that outlives it.
    if (this.#stopRequested || this.#stopping) return true;
    this.#clearTimer();
    this.#log(`[service-launcher] ${reason} Waiting for free space before retrying.\n`);
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          if ((await this.#serviceStartDiskSpaceBlocker()) !== undefined) return;
          this.#clearTimer();
          await retry();
        }),
      DISK_SPACE_RETRY_MS,
    );
    return true;
  }

  async #recover(): Promise<void> {
    // A restart deferred by `sshcode update` is done no matter who restarted the
    // service, but only once this launcher is the version the marker waits
    // for: a launcher that came up between the CLI writing the marker and
    // writing the new state still runs the old version, and the marker has to
    // outlive it.
    const restartPending = restartPendingPath(this.#baseDir);
    const awaitedVersion = await NodeFSP.readFile(restartPending, "utf8").catch(() => undefined);
    if (awaitedVersion?.trim() === this.#state.activeVersion) {
      await NodeFSP.rm(restartPending, { force: true }).catch(() => undefined);
    }
    const update = this.#state.update;
    if (update?.status !== "pending") {
      if (
        update !== undefined &&
        !(update.status === "failed" && update.reason === RESTORE_CONFLICT)
      ) {
        await discardDatabaseBackup(this.#baseDir, update.id).catch(() => undefined);
      }
      await this.#startChild(this.#state.activeVersion, "active", update);
      return;
    }
    if (await databaseRestorePending(this.#baseDir, update)) {
      await this.#returnToPrevious(update, "failed", "rollback-interrupted");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, update.targetVersion))) {
      await this.#returnToPrevious(update, "failed", "target-runtime-missing");
      return;
    }
    await this.#startTrial(update);
  }

  async #startTrial(pending: PendingServiceUpdate): Promise<void> {
    if (await this.#deferForDiskSpace(() => this.#startTrial(pending))) return;
    try {
      await backupDatabaseOnce(this.#baseDir, pending);
    } catch (error) {
      this.#log(
        `[service-launcher] Backing up the database before the update failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      await this.#returnToPrevious(pending, "failed", "db-backup-failed");
      return;
    }
    try {
      await this.#startChild(pending.targetVersion, "trial", pending);
    } catch {
      await this.#returnToPrevious(pending, "failed", "candidate-start-failed");
    }
  }

  async #startChild(version: string, role: ChildRole, update?: ServiceUpdateRecord): Promise<void> {
    if (this.#stopping) return;
    if (
      await this.#deferForDiskSpace(() =>
        role === "trial" && update?.status === "pending"
          ? this.#startTrial(update)
          : this.#startChild(version, role, update),
      )
    )
      return;
    if (!(await runtimeExists(this.#baseDir, version))) {
      throw new Error(`SSHCode ${version} is not completely installed. Try the update again.`);
    }
    if (this.#stopping) return;
    const paths = runtimePaths(this.#baseDir, version);
    const context: ServiceLauncherContext = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: version,
      ...(update === undefined ? {} : { update }),
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const child = NodeChildProcess.spawn(spawnArguments.command, spawnArguments.args, {
      env: { ...process.env, [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) => this.#enqueue(() => Promise.reject(error)));
        resolve();
      });
    });
    if (this.#stopping) {
      await terminateChild(child);
      return;
    }

    const managed: ManagedChild = {
      version,
      role,
      process: child,
    };
    this.#child = managed;
    child.on("message", (value) => {
      const message = decodeServiceLauncherChildMessage(value);
      if (message !== undefined) this.#enqueue(() => this.#handleMessage(managed, message));
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );

    if (role === "trial") {
      this.#timer = setTimeout(
        () => this.#enqueue(() => this.#handlePreparedTimeout(managed)),
        PREPARED_TIMEOUT_MS,
      );
    }
  }

  async #handleMessage(child: ManagedChild, message: ServiceLauncherChildMessage): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message);
      return;
    }
    await this.#handlePrepared(child, message.updateId);
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
  ): Promise<void> {
    const reject = (reason: string) =>
      sendMessage(child.process, { type: "update-rejected", reason });
    if (child.role !== "active") {
      await reject("This computer is already being updated.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("This computer is already being updated.");
      return;
    }
    if (this.#state.update?.status === "pending") {
      await reject("This computer is already being updated.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("This is not a version of SSHCode.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, child.version) <= 0) {
      await reject("This computer already has this version or a newer one.");
      return;
    }
    if (!NodePath.isAbsolute(message.dbPath)) {
      await reject("The requested database path is not absolute.");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, message.targetVersion))) {
      await reject("The downloaded version is not complete. Try again.");
      return;
    }
    // A check that cannot run refuses the update too: the alternative is
    // stopping the server without knowing whether the backup fits.
    const backupBlocker = await databaseBackupBlocker(
      this.#baseDir,
      message.dbPath,
      this.#backupSpaceProbe,
    ).catch(
      (error: unknown) =>
        `Could not check that the database backup fits before updating: ${error instanceof Error ? error.message : String(error)}. The server was not stopped.`,
    );
    // The child may have exited during the check. Its queued exit transition
    // reports that; answering it or recording a pending update would not.
    if (!child.process.connected) return;
    if (backupBlocker !== undefined) {
      await reject(backupBlocker);
      return;
    }

    const pending: PendingServiceUpdate = {
      id: NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
    };
    const next: ServiceState = { ...this.#state, update: pending };
    await writeServiceState(this.#statePath, next);
    this.#state = next;
    await sendMessage(child.process, { type: "update-accepted", updateId: pending.id });
    this.#timer = setTimeout(() => this.#enqueue(() => this.#beginTrial(child)), HANDOFF_DELAY_MS);
  }

  async #beginTrial(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    this.#child = null;
    await terminateChild(child.process);
    await this.#startTrial(pending);
  }

  async #handlePrepared(child: ManagedChild, updateId: string): Promise<void> {
    const pending = this.#state.update;
    if (
      child.role !== "trial" ||
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (child.role === "trial" && pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("The new version did not start as expected. Try the update again.");
    }
    this.#clearTimer();
    const committed = terminalUpdate({ pending, status: "committed" });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.targetVersion,
      update: committed,
    };
    await writeServiceState(this.#statePath, next);
    this.#state = next;
    child.role = "active";
    // The commit is already durable, so answer before cleanup: the trial waits
    // for this reply, and dropping a large backup can take longer than that.
    try {
      await sendMessage(child.process, { type: "committed", updateId: committed.id });
    } finally {
      await discardDatabaseBackup(this.#baseDir, committed.id).catch(() => undefined);
    }
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "trial" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    this.#child = null;
    if (code === STATE_DIR_OWNED_EXIT_CODE) {
      await this.#idleWhileStateDirOwned();
      return;
    }
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#startTrial(pending);
      return;
    }
    if (
      await this.#deferForDiskSpace(() =>
        this.#startChild(child.version, "active", this.#state.update),
      )
    )
      return;
    throw new Error(`SSHCode's server stopped by itself (${String(code ?? signal ?? "unknown")}).`);
  }

  /**
   * Another server owns the SSHCode home. Exiting would make systemd or launchd
   * start another refused server, so wait until that one has been gone for a while.
   * A pending update fails without restoring its backup: the other owner may
   * have written to the database since.
   */
  async #idleWhileStateDirOwned(reason = "state-dir-owned"): Promise<void> {
    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      const next: ServiceState = {
        ...this.#state,
        activeVersion: pending.fromVersion,
        update: terminalUpdate({ pending, status: "failed", reason }),
      };
      await writeServiceState(this.#statePath, next);
      this.#state = next;
      if (reason === RESTORE_CONFLICT) {
        this.#log(
          `[service-launcher] Another server took over before rollback. Kept the database backup in ${databaseBackupDir(this.#baseDir, pending.id)}.\n`,
        );
      } else {
        await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
      }
    }
    let freeLooks = 0;
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          freeLooks = (await stateDirOwned(this.#baseDir)) ? 0 : freeLooks + 1;
          if (freeLooks < STATE_DIR_FREE_LOOKS) return;
          this.#clearTimer();
          await this.#startChild(this.#state.activeVersion, "active", this.#state.update);
        }),
      STATE_DIR_LOOK_MS,
    );
    this.#log(
      "[service-launcher] Another SSHCode server owns this SSHCode home. This service starts by itself two minutes after that one has stopped.\n",
    );
  }

  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
  ): Promise<void> {
    if (child !== undefined) {
      this.#child = null;
      await terminateChild(child.process);
    }
    const outcome = terminalUpdate({ pending, status, reason });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: outcome,
    };
    let lock: Awaited<ReturnType<typeof lockForRestore>>;
    try {
      // Tried on a full disk too: it is often the trial that filled it, and this frees that again.
      const backupDir = databaseBackupDir(this.#baseDir, pending.id);
      if (await pathExists(backupDir)) {
        lock = await lockForRestore(this.#baseDir);
        if (lock === undefined) return await this.#idleWhileStateDirOwned(RESTORE_CONFLICT);
        await restoreDatabaseBackup(backupDir, pending);
      }
      await writeServiceState(this.#statePath, next);
    } catch (cause) {
      if (await this.#deferForDiskSpace(() => this.#returnToPrevious(pending, status, reason)))
        return;
      throw cause;
    } finally {
      lock?.close();
    }
    this.#state = next;
    await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
    await this.#startChild(next.activeVersion, "active", outcome);
  }
}

export async function main(): Promise<void> {
  const baseDir = process.env.T3CODE_HOME?.trim();
  if (baseDir === undefined || baseDir === "") {
    throw new Error("T3CODE_HOME is required by the SSHCode service launcher.");
  }
  // A failed stderr write (ENOSPC on a redirected log) is emitted asynchronously; without a listener it is fatal.
  process.stderr.on("error", () => undefined);
  // Here too, since a server that keeps ending early never gets to its own daily look at the log.
  await trimServiceLog(NodePath.join(baseDir, "userdata", "logs", BOOT_SERVICE_LOG_FILE)).catch(
    () => undefined,
  );
  const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
  const state = await readServiceState(statePath);
  await new Launcher(baseDir, state).run();
}
