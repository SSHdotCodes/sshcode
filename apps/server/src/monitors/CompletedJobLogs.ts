// @effect-diagnostics nodeBuiltinImport:off -- completed-job retention verifies filesystem identities.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { checkFolderMounts, removeFolder } from "../workspace/folderRemoval.ts";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** A lost answer is asked for again within hours. Much later the same key means a new run. */
const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_COMPLETED_BYTES = 512 * 1024 * 1024;
const DELIVERED_FILE = ".delivered.json";
/** The last is Finder's, in a folder somebody looked at. */
const LOG_FILES = new Set([
  "output.log",
  "exit",
  "exit.partial",
  "start",
  DELIVERED_FILE,
  ".DS_Store",
]);
const Delivered = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), deliveredAt: Schema.Number }),
);
const encodeDelivered = Schema.encodeSync(Delivered);
const decodeDelivered = Schema.decodeUnknownOption(Delivered);
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Written before removing the durable completion from the monitor journal. */
export async function markJobLogDelivered(logPath: string, now: number): Promise<void> {
  if (NodePath.basename(logPath) !== "output.log") return;
  await NodeFSP.writeFile(
    NodePath.join(NodePath.dirname(logPath), DELIVERED_FILE),
    encodeDelivered({ version: 1, deliveredAt: now }),
    { mode: 0o600, flag: "wx" },
  ).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  });
}

/** What a sweep did. One entry that cannot be read or deleted never keeps the others. */
export interface JobSweep {
  readonly removed: number;
  readonly bytes: number;
  readonly failures: ReadonlyArray<{ readonly path: string; readonly cause: unknown }>;
}

/** Forgets the request keys of old jobs, so that they do not pile up one small file each. */
export async function sweepJobRequests(root: string, now: number): Promise<JobSweep> {
  const directory = await NodeFSP.lstat(root).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!directory?.isDirectory()) return { removed: 0, bytes: 0, failures: [] };
  await checkFolderMounts(root);
  const names = await NodeFSP.readdir(root);
  const failures: Array<JobSweep["failures"][number]> = [];
  let removed = 0;
  for (const name of names) {
    if (!/^[a-f0-9]{64}$/u.test(name)) continue;
    const path = NodePath.join(root, name);
    try {
      const file = await NodeFSP.lstat(path);
      if (!file.isFile() || now - file.mtimeMs < REQUEST_RETENTION_MS) continue;
      const current = await NodeFSP.lstat(root);
      if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino)
        break;
      await NodeFSP.unlink(path);
      removed++;
    } catch (cause) {
      if (!missing(cause)) failures.push({ path, cause });
    }
  }
  return { removed, bytes: 0, failures };
}

interface CompletedLog {
  readonly directory: string;
  readonly ino: number;
  readonly dev: number;
  readonly mtimeMs: number;
  readonly completedAt: number;
  readonly bytes: number;
}

/** The finished job whose log is in `directory`; null when it is not one this may delete. */
async function completedLog(
  directory: string,
  now: number,
  includeLegacy: boolean,
): Promise<CompletedLog | null> {
  const stat = await NodeFSP.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  let bytes = 0;
  for (const file of await NodeFSP.readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !LOG_FILES.has(file.name)) return null;
    bytes += (await NodeFSP.lstat(NodePath.join(directory, file.name))).size;
  }
  const delivered = await NodeFSP.readFile(NodePath.join(directory, DELIVERED_FILE), "utf8")
    .then(decodeDelivered)
    .catch((error: unknown) => {
      if (missing(error)) return Option.none();
      throw error;
    });
  let completedAt: number;
  if (Option.isSome(delivered)) completedAt = delivered.value.deliveredAt;
  else {
    if (!includeLegacy) return null;
    // Older releases removed journal entries on delivery without a marker.
    // A valid exit receipt plus no journal owner proves this is completed work.
    const receipt = NodePath.join(directory, "exit");
    const text = await NodeFSP.readFile(receipt, "utf8").catch((error: unknown) => {
      if (missing(error)) return "";
      throw error;
    });
    if (!/^\d+\s*$/u.test(text)) return null;
    completedAt = (await NodeFSP.lstat(receipt)).mtimeMs;
  }
  if (!Number.isFinite(completedAt) || completedAt > now) return null;
  return { directory, ino: stat.ino, dev: stat.dev, mtimeMs: stat.mtimeMs, completedAt, bytes };
}

/** Whole completed logs expire; live/recoverable logs and their byte offsets never change. */
export async function sweepCompletedJobLogs(input: {
  readonly root: string;
  readonly now: number;
  readonly isProtected: (directory: string) => boolean;
  readonly includeLegacy?: boolean;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
}): Promise<JobSweep> {
  const root = await NodeFSP.lstat(input.root).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (root === null || !root.isDirectory() || root.isSymbolicLink())
    return { removed: 0, bytes: 0, failures: [] };
  const failures: Array<JobSweep["failures"][number]> = [];
  const candidates: Array<CompletedLog> = [];
  for (const entry of await NodeFSP.readdir(input.root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^monitor-[a-f0-9-]{36}$/u.test(entry.name)) continue;
    const directory = NodePath.join(input.root, entry.name);
    if (input.isProtected(directory)) continue;
    try {
      const log = await completedLog(directory, input.now, input.includeLegacy === true);
      if (log !== null) candidates.push(log);
    } catch (cause) {
      if (!missing(cause)) failures.push({ path: directory, cause });
    }
  }
  candidates.sort((left, right) => left.completedAt - right.completedAt);
  let total = candidates.reduce((sum, entry) => sum + entry.bytes, 0);
  let removed = 0;
  let bytes = 0;
  for (const candidate of candidates) {
    if (
      input.now - candidate.completedAt < (input.maxAgeMs ?? RETENTION_MS) &&
      total <= (input.maxBytes ?? MAX_COMPLETED_BYTES)
    )
      continue;
    try {
      const currentRoot = await NodeFSP.lstat(input.root);
      const current = await NodeFSP.lstat(candidate.directory);
      if (
        currentRoot.ino !== root.ino ||
        currentRoot.dev !== root.dev ||
        currentRoot.isSymbolicLink() ||
        current.ino !== candidate.ino ||
        current.dev !== candidate.dev ||
        current.isSymbolicLink() ||
        current.mtimeMs !== candidate.mtimeMs ||
        input.isProtected(candidate.directory)
      )
        continue;
      await removeFolder(candidate.directory);
    } catch (cause) {
      if (!missing(cause)) failures.push({ path: candidate.directory, cause });
      continue;
    }
    total -= candidate.bytes;
    bytes += candidate.bytes;
    removed++;
  }
  return { removed, bytes, failures };
}
