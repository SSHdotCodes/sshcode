// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- POSIX atomic activation, receipt identities, and persistent wall time.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  providerSourceChecks,
  type ProviderSourceCheck,
  type ProviderInstallation,
} from "@t3tools/provider-core/server/maintenance";
import { object } from "./NativePreferences.ts";

/** Thrown when staging hits a transient lock or busy condition and should retry later without recording a failure. */
export class HarnessUpdateDeferredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessUpdateDeferredError";
  }
}

type Phase = "checking" | "updated" | "undone" | "restored" | "failed" | "blocked";
export interface RecordOfUpdate {
  readonly phase: Phase;
  readonly at: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly before: string;
  readonly backup?: string;
  readonly retryFetch?: true;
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
async function stamp(path: string) {
  const stat = await NodeFSP.lstat(path, { bigint: true });
  check(
    (stat.isFile() || stat.isSymbolicLink()) &&
      Number(stat.uid) === process.getuid?.() &&
      (stat.isSymbolicLink() || !(Number(stat.mode) & 0o002)),
  );
  return NodeCrypto.createHash("sha256")
    .update([stat.dev, stat.ino, stat.size, stat.mtimeNs].join("-"))
    .digest("hex");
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
    return rec as unknown as RecordOfUpdate;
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
    await h.writeFile(JSON.stringify(rec));
    await h.sync();
  } finally {
    await h.close();
  }
  await NodeFSP.rename(tmp, file);
}
const previous = (inst: ProviderInstallation, id: string) =>
  NodePath.join(inst.root, id + ".previous");

// Darwin's link(2) follows symlinks. Copy their literal target instead,
// including relative paths, and remember the identity of that new link.
// A regular file remains hard-linked to the original, even while running.
async function keepPrevious(entry: string, old: string, before: string) {
  if (!(await NodeFSP.lstat(entry)).isSymbolicLink()) {
    await NodeFSP.link(entry, old);
    check((await stamp(old)) === before);
    return before;
  }
  const target = await NodeFSP.readlink(entry);
  check((await stamp(entry)) === before);
  await NodeFSP.symlink(target, old);
  const backup = await stamp(old);
  check((await NodeFSP.readlink(old)) === target);
  return backup;
}
async function restore(inst: ProviderInstallation, rec: RecordOfUpdate, undo: boolean) {
  const prior = previous(inst, rec.id);
  const now = await selected(inst.entry);
  // A process can die after rename has consumed the backup but before
  // verification. The selected original inode is itself the proof then.
  const backup = rec.backup ?? rec.before;
  if (now !== rec.before && now !== backup) {
    check((await stamp(prior)) === backup);
    check(now === rec.after || (!inst.stage && rec.after === "" && rec.phase === "checking"));
    await NodeFSP.rename(prior, inst.entry);
  }
  check((await stamp(inst.entry)) === (now === rec.before ? rec.before : backup));
  await inst.check(inst.entry, rec.from, AbortSignal.timeout(65000));
  await inst.restorePreferences?.(AbortSignal.timeout(15000));
  const next = {
    ...rec,
    phase: undo ? ("undone" as const) : ("restored" as const),
    at: new Date().toISOString(),
  };
  await save(inst, next);
  return next;
}
export function skipRelease(record: RecordOfUpdate | undefined, next: string, now = Date.now()) {
  if (!record) return false;
  if (record.phase === "blocked" || record.phase === "checking") return true;
  if (record.to !== next || record.phase === "updated") return false;
  // Give a failed download one more chance on a later pass. A failed
  // startup or a deliberate Undo never causes an automatic reinstall.
  return !(record.retryFetch && now - Date.parse(record.at) >= 30 * 60_000);
}
export async function undoUpdate(inst: ProviderInstallation, receipt: string) {
  await anchor(inst);
  const rec = await lastUpdate(inst);
  check(
    rec && rec.phase === "updated" && receipt === rec.id && (await stamp(inst.entry)) === rec.after,
  );
  // Record intent before switching so a restart finishes verification.
  const pending = { ...rec, phase: "checking" as const };
  await save(inst, pending);
  return restore(inst, pending, true);
}
export async function recoverUpdate(inst: ProviderInstallation) {
  const rec = await lastUpdate(inst);
  if (rec?.phase !== "checking") return rec;
  await anchor(inst);
  return restore(inst, rec, false);
}
export async function installRelease(
  inst: ProviderInstallation,
  from: string,
  to: string,
  runPointer: () => Promise<void>,
  signal: AbortSignal,
) {
  check(versionFormat.test(from) && versionFormat.test(to) && from !== to);
  await anchor(inst);
  const last = await lastUpdate(inst);
  check(last?.phase !== "checking" && last?.phase !== "blocked");
  const id = token();
  const folder = NodePath.join(inst.root, id);
  const old = previous(inst, id);
  const link = NodePath.join(inst.root, id + ".next");
  const before = await stamp(inst.entry);
  let rec: RecordOfUpdate = {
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
  let committed = false,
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
    rec = { ...rec, backup: await keepPrevious(inst.entry, old, before) };
    await save(inst, rec);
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
    const done = { ...rec, phase: "updated" as const, at: new Date().toISOString() };
    await save(inst, done);
    return done;
  } catch (error) {
    if (error instanceof HarnessUpdateDeferredError && !committed && (await selected(inst.entry)) === before) {
      if (inst.stage) await NodeFSP.rm(folder, { force: true, recursive: true }).catch(() => {});
      await NodeFSP.unlink(link).catch(() => {});
      await NodeFSP.unlink(old).catch(() => {});
      throw error;
    }
    const reason = failureReason(error);
    if (reason) rec = { ...rec, reason };
    if (!committed && (await selected(inst.entry)) === before) {
      if (inst.stage) await NodeFSP.rm(folder, { force: true, recursive: true }).catch(() => {});
      await NodeFSP.unlink(link).catch(() => {});
      await NodeFSP.unlink(old).catch(() => {});
      const unchanged = {
        ...rec,
        phase: "failed" as const,
        at: new Date().toISOString(),
        ...(verifying && inst.sourceChecks ? { sourceRefused: true as const } : {}),
        ...(fetching && last?.to !== to ? { retryFetch: true as const } : {}),
      };
      await save(inst, unchanged);
      return unchanged;
    }
    try {
      return await restore(inst, rec, false);
    } catch {
      const blocked = { ...rec, phase: "blocked" as const, at: new Date().toISOString() };
      await save(inst, blocked);
      return blocked;
    }
  }
}
