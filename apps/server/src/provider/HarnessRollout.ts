// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- POSIX atomic activation, receipt identities, and persistent wall time.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  providerSourceChecks,
  type ProviderSourceCheck,
  type ProviderInstallation,
} from "@t3tools/provider-core/server/maintenance";
import { object } from "./NativePreferences.ts";

/**
 * Thrown when staging hits a transient lock or busy condition, or the server stops, and should retry
 * later without recording a failure.
 */
export class HarnessUpdateDeferredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessUpdateDeferredError";
  }
}
/**
 * A step ran out of time. That says how busy the computer is, not that the release is bad, so the
 * release is tried again later.
 */
export class HarnessTimeoutError extends Error {
  constructor(message = "It took too long.") {
    super(message);
    this.name = "HarnessTimeoutError";
  }
}
/** Nothing could be started at all: too many programs are open, or too little memory is left. */
export const outOfProcesses = (code: unknown) =>
  code === "EAGAIN" || code === "EMFILE" || code === "ENFILE" || code === "ENOMEM";
/** Long enough for a small folder. The server that is stopping must not wait for a large one. */
const STOPPED_CLEANUP_MS = 1000;

type Phase = "checking" | "updated" | "undone" | "restored" | "failed" | "blocked";
export interface RecordOfUpdate {
  readonly phase: Phase;
  readonly at: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly before: string;
  readonly backup?: string;
  /** The file behind a saved launcher link. Older records only identify the link itself. */
  readonly backupTarget?: string;
  /** No evidence of a bad release: download failure, timeout or full disk. */
  readonly retryFetch?: true;
  /** Not the first such failure of this release. */
  readonly again?: true;
  /** A later failed attempt must not erase the owner's decision to skip this release. */
  readonly undoneVersion?: string;
  /** An Undo that is still being checked. */
  readonly undo?: true;
  /** Keep today's launcher until the one Undo selects has opened a chat. */
  readonly undoFallback?: { id: string; backup: string; backupTarget?: string };
  readonly sourceChecks?: ReadonlyArray<ProviderSourceCheck>;
  readonly sourceRefused?: true;
  /** Why a failed, restored or blocked update stopped, short enough for a status row. */
  readonly reason?: string;
  readonly after: string;
}

function validChecks(value: unknown): value is ReadonlyArray<ProviderSourceCheck> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 4 &&
    value.every((key) => typeof key === "string" && Object.hasOwn(providerSourceChecks, key))
  );
}
export function sourceCheckLabel(record: RecordOfUpdate) {
  return record.sourceChecks?.map((key) => providerSourceChecks[key]).join(" · ");
}

const REASON_MAX = 240;
const TOO_SLOW = "it took too long and is tried again later";
const FULL = "the disk is full. Free some space and try again";
const PERMISSION = "SSHCode lacks permission to update this installation";
function temporaryFailure(error: unknown, signal: AbortSignal) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (signal.aborted || error instanceof HarnessTimeoutError || outOfProcesses(code))
    return TOO_SLOW;
  if (code === "ENOSPC" || code === "EDQUOT") return FULL;
  if (code === "EACCES" || code === "EPERM") return PERMISSION;
  return undefined;
}
const CUT = "it was cut off and is tried again later";
/** For a version that is already switched on. Going back, or giving up on it, costs more than waiting. */
const CHECK_MS = 7 * 60_000;
/**
 * The last line a failed program wrote, which says why. Only Node ends with a stack and its own
 * version, so its error is further up.
 */
export function lastWords(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (!/^Node\.js v\d/.test(lines.at(-1) ?? "")) return lines.at(-1);
  return lines.findLast((line) => /^\w*Error(?: \[\w+\])?: /.test(line)) ?? lines.at(-2);
}
/** One printable line from a thrown error, for the record and the status row. */
export function failureReason(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const text = Array.from(raw, (char) => (char < " " || char === "\x7f" ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return;
  return text.length <= REASON_MAX ? text : text.slice(0, REASON_MAX - 1) + "…";
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("The provider installation has changed.");
}
const idFormat = /^[a-f0-9]{32}$/;
const versionFormat = /^\d{1,10}\.\d{1,10}\.\d{1,10}(?:-R\d+(?:\.\d+)?)?$/;
const token = () => NodeCrypto.randomBytes(16).toString("hex");
const filename = (inst: ProviderInstallation) => {
  check(/^[a-zA-Z0-9_.-]{1,90}$/.test(inst.key));
  return NodePath.join(inst.root, inst.key + ".json");
};
const notFound = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

async function directory(folder: string, create: boolean) {
  if (create)
    await NodeFSP.mkdir(folder, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  const stat = await NodeFSP.lstat(folder);
  check(
    stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o077) === 0 &&
      (await NodeFSP.realpath(folder)) === folder,
  );
}
function identity(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }) {
  return NodeCrypto.createHash("sha256")
    .update([stat.dev, stat.ino, stat.size, stat.mtimeNs].join("-"))
    .digest("hex");
}
async function stamp(path: string) {
  const stat = await NodeFSP.lstat(path, { bigint: true });
  check(
    (stat.isFile() || stat.isSymbolicLink()) &&
      Number(stat.uid) === process.getuid?.() &&
      (stat.isSymbolicLink() || !(Number(stat.mode) & 0o002)),
  );
  return identity(stat);
}
async function selected(path: string) {
  try {
    return await stamp(path);
  } catch (error) {
    if (notFound(error)) return "";
    throw error;
  }
}
async function anchor(inst: ProviderInstallation) {
  const base = NodePath.dirname(inst.entry);
  const stat = await NodeFSP.lstat(base);
  check(
    stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o002) === 0 &&
      (await NodeFSP.realpath(base)) === base,
  );
  await directory(inst.root, true);
}
export async function lastUpdate(inst: ProviderInstallation): Promise<RecordOfUpdate | undefined> {
  try {
    await directory(inst.root, false);
    const file = filename(inst);
    const stat = await NodeFSP.lstat(file);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o077) === 0 &&
        stat.size < 2048,
    );
    const rec = object(JSON.parse(await NodeFSP.readFile(file, "utf8")));
    const fallback = object(rec.undoFallback);
    check(
      typeof rec.id === "string" &&
        idFormat.test(rec.id) &&
        typeof rec.at === "string" &&
        new Date(rec.at).toISOString() === rec.at &&
        typeof rec.phase === "string" &&
        ["checking", "updated", "undone", "restored", "failed", "blocked"].includes(rec.phase) &&
        typeof rec.before === "string" &&
        /^[a-f0-9]{64}$/.test(rec.before) &&
        (rec.backup === undefined ||
          (typeof rec.backup === "string" && /^[a-f0-9]{64}$/.test(rec.backup))) &&
        (rec.backupTarget === undefined ||
          (typeof rec.backupTarget === "string" && /^[a-f0-9]{64}$/.test(rec.backupTarget))) &&
        (rec.undoneVersion === undefined ||
          (typeof rec.undoneVersion === "string" && versionFormat.test(rec.undoneVersion))) &&
        (rec.undoFallback === undefined ||
          (rec.undo === true &&
            rec.phase === "checking" &&
            typeof fallback.id === "string" &&
            idFormat.test(fallback.id) &&
            typeof fallback.backup === "string" &&
            /^[a-f0-9]{64}$/.test(fallback.backup) &&
            (fallback.backupTarget === undefined ||
              (typeof fallback.backupTarget === "string" &&
                /^[a-f0-9]{64}$/.test(fallback.backupTarget))))) &&
        (rec.sourceChecks === undefined || validChecks(rec.sourceChecks)) &&
        (rec.sourceRefused === undefined ||
          (rec.phase === "failed" &&
            rec.sourceRefused === true &&
            rec.sourceChecks === undefined)) &&
        (rec.retryFetch === undefined || (rec.phase === "failed" && rec.retryFetch === true)) &&
        (rec.reason === undefined ||
          (typeof rec.reason === "string" &&
            rec.reason.length > 0 &&
            rec.reason.length <= REASON_MAX)) &&
        typeof rec.after === "string" &&
        /^(?:|[a-f0-9]{64})$/.test(rec.after) &&
        typeof rec.from === "string" &&
        typeof rec.to === "string" &&
        versionFormat.test(rec.from) &&
        versionFormat.test(rec.to),
    );
    const record = rec as unknown as RecordOfUpdate;
    // A same-version reinstall isn't our verified release. A lost backup can't offer Undo.
    if (
      record.phase === "updated" &&
      ((await selected(inst.entry)) !== record.after || !(await hasBackup(inst, record)))
    )
      return;
    return record;
  } catch (error) {
    if (notFound(error)) return;
    throw error;
  }
}
async function save(inst: ProviderInstallation, rec: RecordOfUpdate) {
  const file = filename(inst);
  const tmp = file + "." + token();
  const h = await NodeFSP.open(tmp, "wx", 0o600);
  try {
    try {
      await h.writeFile(JSON.stringify(rec));
      await h.sync();
    } finally {
      await h.close();
    }
    await NodeFSP.rename(tmp, file);
  } catch (error) {
    await NodeFSP.unlink(tmp).catch(() => {});
    throw error;
  }
}
const previous = (inst: ProviderInstallation, id: string) =>
  NodePath.join(inst.root, id + ".previous");

const brokenLink = (error: NodeJS.ErrnoException) =>
  notFound(error) || error.code === "ENOTDIR" || error.code === "ELOOP";

async function hasBackup(inst: ProviderInstallation, rec: RecordOfUpdate) {
  const file = previous(inst, rec.id);
  if ((await selected(file)) !== (rec.backup ?? rec.before)) return false;
  if (!(await NodeFSP.lstat(file)).isSymbolicLink()) return true;
  // A relative link only works from its original location, not the backup folder.
  const target = await NodeFSP.readlink(file);
  const path = NodePath.isAbsolute(target) ? target : NodePath.dirname(inst.entry) + "/" + target;
  const stat = await NodeFSP.stat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (brokenLink(error)) return;
    throw error;
  });
  return (
    !!stat &&
    stat.isFile() &&
    stat.size > 0n &&
    (!rec.backupTarget || identity(stat) === rec.backupTarget)
  );
}

// Darwin's link(2) follows symlinks. Copy their literal target instead,
// including relative paths, and remember the identity of that new link.
// A regular file remains hard-linked to the original, even while running.
async function keepPrevious(entry: string, old: string, before: string) {
  if (!(await NodeFSP.lstat(entry)).isSymbolicLink()) {
    await NodeFSP.link(entry, old);
    check((await stamp(old)) === before);
    return { backup: before };
  }
  const target = await NodeFSP.readlink(entry);
  const backupTarget = identity(await NodeFSP.stat(entry, { bigint: true }));
  check((await stamp(entry)) === before);
  await NodeFSP.symlink(target, old);
  const backup = await stamp(old);
  check((await NodeFSP.readlink(old)) === target);
  return { backup, backupTarget };
}
const within = (ms: number, stop: AbortSignal | undefined) =>
  AbortSignal.any([AbortSignal.timeout(ms), ...(stop ? [stop] : [])]);
async function restore(
  inst: ProviderInstallation,
  { undo, undoFallback, ...rec }: RecordOfUpdate,
  stop: AbortSignal | undefined,
  /** Retries this release later instead of refusing it: untouched or only timed out. */
  retry?: { readonly reason?: string; readonly again?: boolean },
) {
  const prior = previous(inst, rec.id);
  const now = await selected(inst.entry);
  // A process can die after rename has consumed the backup but before
  // verification. The selected original inode is itself the proof then.
  const backup = rec.backup ?? rec.before;
  if (now !== rec.before && now !== backup) {
    check(await hasBackup(inst, rec));
    check(now === rec.after || (!inst.stage && rec.after === "" && rec.phase === "checking"));
    await NodeFSP.rename(prior, inst.entry);
  }
  const restored = now === rec.before ? rec.before : backup;
  check((await stamp(inst.entry)) === restored);
  try {
    await inst.check(inst.entry, rec.from, within(CHECK_MS, stop));
    await inst.restorePreferences?.(within(15000, stop));
  } catch (error) {
    // The backed-up file can still be intact while a dependency it needs is gone.
    // A stop leaves both choices for recovery. Never overwrite a manual replacement.
    if (
      undoFallback &&
      !stop?.aborted &&
      (await hasBackup(inst, { ...rec, ...undoFallback })) &&
      (await selected(inst.entry)) === backup
    ) {
      await NodeFSP.rename(previous(inst, undoFallback.id), inst.entry);
      await NodeFSP.unlink(filename(inst));
    }
    throw error;
  }
  check((await stamp(inst.entry)) === restored);
  const next: RecordOfUpdate = {
    ...rec,
    ...(retry
      ? {
          phase: "failed",
          retryFetch: true,
          ...(retry.again ? { again: true } : {}),
          ...(retry.reason ? { reason: retry.reason } : {}),
        }
      : { phase: undo ? "undone" : "restored" }),
    at: new Date().toISOString(),
  };
  await save(inst, next);
  if (undoFallback) await NodeFSP.unlink(previous(inst, undoFallback.id)).catch(() => {});
  return next;
}
export function skipRelease(record: RecordOfUpdate | undefined, next: string, now = Date.now()) {
  if (!record) return false;
  if (record.phase === "blocked" || record.phase === "checking") return true;
  if (record.phase === "updated") return false;
  if (record.undoneVersion === next) return true;
  if (record.to !== next) return false;
  // Try a failed download, or one that took too long, again on a later pass: once soon, then once
  // a day. A failed startup or a deliberate Undo never causes an automatic reinstall.
  const wait = (record.again ? 24 * 60 : 30) * 60_000;
  // After a clock correction, a future receipt cannot date the last attempt.
  const age = now - Date.parse(record.at);
  return !record.retryFetch || (age >= 0 && age < wait);
}
/**
 * The first download or check of a release that went wrong on the way. Automatic updates try it again
 * within the hour, so there is nothing to tell yet. A full disk needs somebody.
 */
export const healsByItself = (record: RecordOfUpdate) =>
  record.phase === "failed" &&
  record.retryFetch === true &&
  record.again === undefined &&
  record.reason !== FULL &&
  record.reason !== PERMISSION;
/** Cut by `stop`, the switch stays recorded and `recoverUpdate` finishes its check. */
export async function undoUpdate(inst: ProviderInstallation, receipt: string, stop?: AbortSignal) {
  await anchor(inst);
  const rec = await lastUpdate(inst);
  check(
    rec && rec.phase === "updated" && receipt === rec.id && (await stamp(inst.entry)) === rec.after,
  );
  // Record intent before switching so a restart finishes verification.
  const id = token();
  const file = previous(inst, id);
  const copy = await keepPrevious(inst.entry, file, rec.after).catch(
    (error: NodeJS.ErrnoException) => {
      // A broken link may be the very reason for Undo.
      if (brokenLink(error)) return;
      throw error;
    },
  );
  const pending = {
    ...rec,
    phase: "checking" as const,
    undo: true as const,
    ...(copy ? { undoFallback: { id, ...copy } } : {}),
  };
  try {
    await save(inst, pending);
  } catch (error) {
    await NodeFSP.unlink(file).catch(() => {});
    throw error;
  }
  return restore(inst, pending, stop);
}
/**
 * Finishes a switch whose check was cut, by a stop or a crash. One that could be neither kept nor put
 * back is looked at again as well: both checks can fail because the computer was busy.
 */
export async function recoverUpdate(inst: ProviderInstallation, stop?: AbortSignal) {
  const rec = await lastUpdate(inst);
  if (rec?.phase !== "checking" && rec?.phase !== "blocked") return rec;
  await anchor(inst);
  const now = await selected(inst.entry);
  // A manual replacement, or an Undo that lost its backup before switching, leaves nothing to do.
  if (
    now &&
    rec.after &&
    now !== rec.before &&
    now !== rec.backup &&
    (now !== rec.after || (rec.undo && !(await hasBackup(inst, rec))))
  ) {
    await NodeFSP.unlink(filename(inst));
    return;
  }
  try {
    return await settle(inst, rec, stop);
  } catch (error) {
    if (rec.phase === "checking" || stop?.aborted) throw error;
    return rec;
  }
}
async function settle(
  inst: ProviderInstallation,
  rec: RecordOfUpdate,
  stop: AbortSignal | undefined,
) {
  const retry = rec.reason === TOO_SLOW || rec.reason === FULL || rec.reason === PERMISSION;
  // The release had passed its checks when it was switched on. Going back would refuse it for good.
  if (!rec.undo && rec.after && (await selected(inst.entry)) === rec.after) {
    const signal = within(CHECK_MS, stop);
    try {
      await inst.check(inst.entry, rec.to, signal);
    } catch (error) {
      if (stop?.aborted) throw error;
      const reason = temporaryFailure(error, signal);
      if (reason) {
        // A second stop can come after restore switches back but before it finishes checking.
        const pending = { ...rec, reason };
        await save(inst, pending);
        return restore(inst, pending, stop, {});
      }
      return restore(inst, rec, stop, retry ? {} : undefined);
    }
    check((await stamp(inst.entry)) === rec.after);
    // A full disk leaves the check pending. It must not spend the backup on a working release.
    const done = { ...rec, phase: "updated" as const, at: new Date().toISOString() };
    await save(inst, done);
    return done;
  }
  // A direct update records the new launcher only after switching. If even the failure
  // note didn't fit, the checking record survives both the switch and a cut during restore.
  const cutDuringCheck =
    !inst.stage && !rec.undo && rec.phase === "checking" && !rec.after && !rec.reason;
  // Going back uses up the kept link. Still there next to the old version, there was no switch.
  const untouched =
    !rec.undo &&
    (await selected(inst.entry)) === rec.before &&
    (await selected(previous(inst, rec.id))) !== "";
  return restore(
    inst,
    rec,
    stop,
    cutDuringCheck || untouched ? { reason: CUT } : retry ? {} : undefined,
  );
}
/**
 * `stop` ends it at once when the server stops: a release that is not switched on yet leaves no trace,
 * one that is keeps its record for `recoverUpdate`.
 */
export async function installRelease(
  inst: ProviderInstallation,
  from: string,
  to: string,
  runPointer: () => Promise<void>,
  limit: AbortSignal,
  stop?: AbortSignal,
) {
  const signal = stop ? AbortSignal.any([limit, stop]) : limit;
  check(versionFormat.test(from) && versionFormat.test(to) && from !== to);
  await anchor(inst);
  const last = await lastUpdate(inst);
  check(last?.phase !== "checking" && last?.phase !== "blocked");
  const id = token();
  const folder = NodePath.join(inst.root, id);
  const old = previous(inst, id);
  const link = NodePath.join(inst.root, id + ".next");
  const before = await stamp(inst.entry);
  const undoneVersion = last?.phase === "undone" ? last.to : last?.undoneVersion;
  let rec: RecordOfUpdate = {
    ...(last?.from === from && undoneVersion ? { undoneVersion } : {}),
    id,
    from,
    to,
    before,
    after: "",
    phase: "checking",
    at: new Date().toISOString(),
  };
  const collectChecks = () => {
    if (!inst.sourceChecks) return;
    const proof = inst.sourceChecks();
    check(validChecks(proof));
    rec = { ...rec, sourceChecks: [...proof] };
  };
  let verifying = false;
  let saved = false,
    committed = false,
    passed = false,
    fetching = false;
  try {
    if (inst.stage) {
      await NodeFSP.mkdir(folder, { mode: 0o700 });
      fetching = true;
      verifying = true;
      const candidate = await inst.stage(folder, to, signal, from);
      collectChecks();
      verifying = false;
      fetching = false;
      await directory(folder, false);
      check(
        NodePath.isAbsolute(candidate) &&
          candidate.startsWith(folder + "/") &&
          (await NodeFSP.realpath(candidate)).startsWith(folder + "/"),
      );
      await inst.check(candidate, to, signal);
      await NodeFSP.symlink(candidate, link);
      rec = { ...rec, after: await stamp(link) };
    }
    signal.throwIfAborted();
    check((await stamp(inst.entry)) === before);
    rec = { ...rec, ...(await keepPrevious(inst.entry, old, before)) };
    await save(inst, rec);
    saved = true;
    check((await stamp(inst.entry)) === before);
    if (inst.stage) await NodeFSP.rename(link, inst.entry);
    else {
      verifying = true;
      await runPointer();
      collectChecks();
      verifying = false;
    }
    committed = true;
    const after = await stamp(inst.entry);
    check(after !== before && (!rec.after || after === rec.after));
    rec = { ...rec, after };
    await inst.check(inst.entry, to, signal);
    await inst.restorePreferences?.(signal);
    signal.throwIfAborted();
    check((await stamp(inst.entry)) === after);
    passed = true;
    const done = { ...rec, phase: "updated" as const, at: new Date().toISOString() };
    await save(inst, done);
    return done;
  } catch (error) {
    // Only this note didn't fit on the disk. `recoverUpdate` writes it later.
    if (passed) throw error;
    const deferred = stop?.aborted
      ? new HarnessUpdateDeferredError("SSHCode stopped. The update starts again afterwards.")
      : error instanceof HarnessUpdateDeferredError
        ? error
        : undefined;
    if (deferred && committed) throw deferred;
    if (deferred && (await selected(inst.entry)) === before) {
      await NodeFSP.unlink(link).catch(() => {});
      // Once the checking record is on disk, keeping the backup tells recovery no switch ran.
      if (!saved) await NodeFSP.unlink(old).catch(() => {});
      if (inst.stage) {
        // Under this name the retention pass finishes what is left of it.
        const doomed = NodePath.join(inst.root, ".removing-" + id);
        await NodeFSP.rename(folder, doomed).catch(() => {});
        const removed = NodeFSP.rm(doomed, { force: true, recursive: true }).catch(() => {});
        await (stop?.aborted
          ? Promise.race([
              removed,
              NodeTimersPromises.setTimeout(STOPPED_CLEANUP_MS, undefined, { ref: false }),
            ])
          : removed);
      }
      throw deferred;
    }
    const temporary = temporaryFailure(error, limit);
    const reason = temporary ?? failureReason(error);
    if (reason) rec = { ...rec, reason };
    if (!committed && (await selected(inst.entry)) === before) {
      if (inst.stage) await NodeFSP.rm(folder, { force: true, recursive: true }).catch(() => {});
      await NodeFSP.unlink(link).catch(() => {});
      const untested = fetching || !!temporary || inst.retryLater?.(error) === true;
      const unchanged = {
        ...rec,
        phase: "failed" as const,
        at: new Date().toISOString(),
        ...(verifying && inst.sourceChecks ? { sourceRefused: true as const } : {}),
        ...(untested ? { retryFetch: true as const } : {}),
        ...(untested && last?.to === to ? { again: true as const } : {}),
      };
      // Recovery needs the backup to tell a failed switch from a completed rollback.
      if (!saved) await NodeFSP.unlink(old).catch(() => {});
      await save(inst, unchanged);
      if (saved) await NodeFSP.unlink(old).catch(() => {});
      return unchanged;
    }
    try {
      if (temporary && saved) await save(inst, rec);
      return await restore(inst, rec, stop, temporary ? { again: last?.to === to } : undefined);
    } catch (cause) {
      if (stop?.aborted) throw cause;
      const blocked = { ...rec, phase: "blocked" as const, at: new Date().toISOString() };
      await save(inst, blocked);
      return blocked;
    }
  }
}
