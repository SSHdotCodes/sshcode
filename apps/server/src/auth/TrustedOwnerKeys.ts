// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - the owner proof is synchronous, so the list is read from disk with plain timestamps
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";

/**
 * The owner's phone key, added on the Mac. A phone's T3 Connect session is bound
 * to a key that never leaves the phone (DPoP). Inside the end-to-end encrypted socket,
 * a session with an added key has full owner rights on any route.
 *
 * One phone at a time: a new one replaces the old one once it is saved.
 *
 * Adding a phone: the Mac shows a one-time code (80 random bits, 10 minutes, 5 tries).
 * The owner types it on the phone, which sends only HMAC(code, its key thumbprint), and
 * only inside the encrypted socket.
 * The relay never sees the code. A proof it reads on the way is bound to the phone's
 * key, so it cannot add a key of its own.
 */
interface Trusted {
  readonly trustedAt: string;
  /** Sessions this key signed in with, so revoking one in Connections removes the phone. */
  readonly sessions: ReadonlyArray<string>;
  /** First time this trusted key completed an encrypted socket handshake on this computer. */
  readonly encryptedConnectedAt?: string;
}

export interface TrustedOwnerKey {
  readonly thumbprint: string;
  readonly label: string;
  readonly trustedAt: string;
}

const MIN_THUMBPRINT = 20;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const PAIRING_TRIES = 5;
const RELOAD_CHECK_MS = 2_000;
const MAX_SESSIONS_PER_KEY = 16;
/** Keys not (yet) trusted whose sessions are remembered, so a relay minting keys can't grow this. */
const MAX_UNTRUSTED_KEYS = 256;
/** Crockford base32, no I L O U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PROOF_CONTEXT = "sshcode-owner-phone-v1:";

let file: string | undefined;
let trusted = new Map<string, Trusted>();
let loadedStamp = "";
let checkedAt = 0;
/**
 * Whether `trusted` is what a file said, so an empty list means "no phone" and not "no idea".
 * A file deleted while running still counts (the owner's phone was removed); one that was never
 * there, or can't be read, doesn't.
 */
let fileKnown = false;
let unreadable = false;
/** `trusted` holds an unsaved shorter list after the file was removed on a full disk. */
let unsaved = false;
let changeListener: (() => void) | undefined;
let pairing: { code: string; expiresAt: number; tries: number } | undefined;
const sessionsByKey = new Map<string, Set<string>>();
const removalListeners = new Map<string, Set<() => void>>();
// While owner connections are watching, a deleted or edited file is noticed within seconds.
let watchTimer: ReturnType<typeof setInterval> | undefined;

function announceRemoved(keys: Iterable<string>): void {
  for (const key of keys) {
    const listeners = removalListeners.get(key);
    removalListeners.delete(key);
    for (const listener of listeners ?? []) {
      try {
        listener();
      } catch {
        // One listener's failure must not keep the others' connections open.
      }
    }
  }
}

/** Every change of the trusted keys: whoever lost trust is disconnected, then listeners run. */
function adopt(next: Map<string, Trusted>, forceNotify = false): void {
  const before = trusted;
  trusted = next;
  const removed = [...before.keys()].filter((key) => !next.has(key));
  announceRemoved(removed);
  if (forceNotify || removed.length > 0 || next.size !== before.size) changeListener?.();
}

function watchWhileListening(): void {
  if (watchTimer !== undefined) return;
  watchTimer = setInterval(() => {
    refresh();
    if (removalListeners.size === 0 && watchTimer !== undefined) {
      clearInterval(watchTimer);
      watchTimer = undefined;
    }
  }, RELOAD_CHECK_MS);
  watchTimer.unref?.();
}

const normalize = (thumbprint: string | undefined) => thumbprint?.trim() ?? "";

/** Code as typed: case, spaces, dashes and look-alike letters don't matter. */
export const normalizePairingCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]/gu, "").replace(/O/gu, "0").replace(/[IL]/gu, "1");

/** What the phone sends: HMAC-SHA256 keyed by the code, over its own key thumbprint. */
export const ownerPhonePairingProof = (code: string, thumbprint: string): string =>
  NodeCrypto.createHmac("sha256", normalizePairingCode(code))
    .update(PROOF_CONTEXT + normalize(thumbprint))
    .digest("base64url");

/**
 * A stable name for a trusted key in the list: 64 bits, so a relay can't make a key of its
 * own with the same name. Not a secret, not a check. The phone shows the same name.
 */
const labelFor = (thumbprint: string) =>
  `Phone ${NodeCrypto.createHash("sha256")
    .update(thumbprint)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase()
    .match(/.{4}/gu)!
    .join("-")}`;

const fileStamp = (path: string) => {
  try {
    const stat = NodeFS.statSync(path);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return "missing";
  }
};

function readTrusted(path: string): Map<string, Trusted> {
  const next = new Map<string, Trusted>();
  let text: string;
  const wasUnreadable = unreadable;
  unreadable = false;
  const failed = (cause: unknown) => {
    unreadable = true;
    // Said once, although it is read again until it works.
    if (!wasUnreadable)
      process.emitWarning(`Trusted phone keys unreadable; none are trusted: ${String(cause)}`);
  };
  try {
    text = NodeFS.readFileSync(path, "utf8");
  } catch (cause) {
    if ((cause as { code?: unknown }).code !== "ENOENT") failed(cause);
    return next;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const keys =
      typeof parsed === "object" && parsed !== null && "keys" in parsed ? parsed.keys : undefined;
    if (!Array.isArray(keys)) throw new Error("no keys array");
    for (const entry of keys) {
      if (typeof entry !== "object" || entry === null) continue;
      const thumbprint = "thumbprint" in entry ? entry.thumbprint : undefined;
      const trustedAt = "trustedAt" in entry ? entry.trustedAt : undefined;
      const sessions = "sessions" in entry ? entry.sessions : undefined;
      const encryptedConnectedAt =
        "encryptedConnectedAt" in entry ? entry.encryptedConnectedAt : undefined;
      if (typeof thumbprint !== "string" || normalize(thumbprint).length < MIN_THUMBPRINT) continue;
      next.set(normalize(thumbprint), {
        trustedAt: typeof trustedAt === "string" ? trustedAt : "",
        sessions: Array.isArray(sessions)
          ? sessions
              .filter((id): id is string => typeof id === "string" && id.length > 0)
              .slice(-MAX_SESSIONS_PER_KEY)
          : [],
        ...(typeof encryptedConnectedAt === "string" && encryptedConnectedAt.length > 0
          ? { encryptedConnectedAt }
          : {}),
      });
    }
    fileKnown = true;
  } catch (cause) {
    failed(cause);
  }
  return next;
}

/**
 * Re-read the file when it changed on disk, so deleting it stops new owner connections.
 * Remove in Settings also ends the live ones.
 */
function refresh(force = false): void {
  if (file === undefined) return;
  const now = Date.now();
  // Either way round: with the clock set back, a removal would wait until it caught up.
  if (!force && Math.abs(now - checkedAt) < RELOAD_CHECK_MS) return;
  checkedAt = now;
  const stamp = fileStamp(file);
  if (unsaved && stamp === "missing") return;
  if (!force && stamp === loadedStamp) return;
  unsaved = false;
  const wasUnreadable = unreadable;
  const next = readTrusted(file);
  // A file that couldn't be read (too many open files, say) looks unchanged once it can be:
  // without a stamp it is read again, or the phone would stay locked out.
  loadedStamp = unreadable ? "" : stamp;
  // Deleted or edited by hand: its live owner connections end too. Also notify when recovering
  // from unreadable to empty, so listeners learn that the phone is gone.
  adopt(next, wasUnreadable && !unreadable);
}

export const trustedOwnerKeysFile = (stateDir: string) => `${stateDir}/trusted-owner-keys.json`;

export function loadTrustedOwnerKeys(path: string): void {
  file = path;
  fileKnown = false;
  unsaved = false;
  pairing = undefined;
  sessionsByKey.clear();
  refresh(true);
}

export const isTrustedOwnerKey = (thumbprint: string | undefined): boolean => {
  const key = normalize(thumbprint);
  if (key.length < MIN_THUMBPRINT) return false;
  refresh();
  return trusted.has(key);
};

/**
 * `isTrustedOwnerKey` with the file read again now, so a phone removed by another process a moment
 * ago is refused. Only for a key trusted so far: a failed read trusts nobody and ends the phone's
 * connections, and strangers must not be able to cause reads.
 */
export const isTrustedOwnerKeyFresh = (thumbprint: string | undefined): boolean => {
  if (!isTrustedOwnerKey(thumbprint)) return false;
  refresh(true);
  return trusted.has(normalize(thumbprint));
};

function write(next: ReadonlyMap<string, Trusted>): boolean {
  if (file === undefined) return false;
  const body = JSON.stringify(
    {
      keys: [...next].map(([thumbprint, { trustedAt, sessions, encryptedConnectedAt }]) => ({
        thumbprint,
        trustedAt,
        sessions,
        ...(encryptedConnectedAt !== undefined ? { encryptedConnectedAt } : {}),
      })),
    },
    null,
    2,
  );
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const directory = file.slice(0, Math.max(file.lastIndexOf("/"), 0)) || ".";
    NodeFS.mkdirSync(directory, { recursive: true });
    // A fresh file only: never follow a link or reuse a file left at this path.
    NodeFS.rmSync(temporary, { force: true });
    const fd = NodeFS.openSync(temporary, "wx", 0o600);
    try {
      NodeFS.fchmodSync(fd, 0o600);
      NodeFS.writeFileSync(fd, body);
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(temporary, file);
    try {
      const dir = NodeFS.openSync(directory, "r");
      try {
        NodeFS.fsyncSync(dir);
      } finally {
        NodeFS.closeSync(dir);
      }
    } catch {
      // Directory fsync is best effort; a lost rename fails closed.
    }
    loadedStamp = fileStamp(file);
    checkedAt = Date.now();
    fileKnown = true;
    unreadable = false;
    unsaved = false;
    return true;
  } catch (cause) {
    try {
      NodeFS.rmSync(temporary, { force: true });
    } catch {
      // Leaving a stray temporary file is harmless; it is never read.
    }
    process.emitWarning(`Could not save trusted phone keys: ${String(cause)}`);
    return false;
  }
}

/** Remember which sessions an owner phone key used, so adding or removing it can end them. */
export function noteOwnerPhoneSession(thumbprint: string | undefined, sessionId: string): void {
  const key = normalize(thumbprint);
  if (file === undefined || key.length < MIN_THUMBPRINT) return;
  const sessions = sessionsByKey.get(key) ?? new Set<string>();
  sessions.delete(sessionId);
  sessions.add(sessionId);
  while (sessions.size > MAX_SESSIONS_PER_KEY) sessions.delete(sessions.values().next().value!);
  sessionsByKey.delete(key);
  sessionsByKey.set(key, sessions);
  // A trusted key's sessions are saved, so a revoke in Connections finds the phone after a restart.
  // Read fresh first: a file the owner just deleted or edited must not be written back.
  refresh(true);
  if (sessionsByKey.size > MAX_UNTRUSTED_KEYS) {
    for (const other of sessionsByKey.keys()) {
      if (sessionsByKey.size <= MAX_UNTRUSTED_KEYS) break;
      if (!trusted.has(other)) sessionsByKey.delete(other);
    }
  }
  const entry = trusted.get(key);
  if (entry === undefined || entry.sessions.includes(sessionId)) return;
  const next = new Map(trusted);
  next.set(key, {
    ...entry,
    sessions: [...entry.sessions, sessionId].slice(-MAX_SESSIONS_PER_KEY),
  });
  if (write(next)) trusted = next;
}

/**
 * Records that a currently trusted owner phone key completed an encrypted socket handshake
 * on this computer. Persisted so encrypted-only mode can be enabled only after a proven
 * encrypted connection to this computer.
 */
export function noteOwnerPhoneEncryptedConnection(thumbprint: string | undefined): void {
  const key = normalize(thumbprint);
  if (file === undefined || key.length < MIN_THUMBPRINT) return;
  refresh(true);
  const entry = trusted.get(key);
  if (entry === undefined || entry.encryptedConnectedAt !== undefined) return;
  const next = new Map(trusted);
  next.set(key, {
    ...entry,
    encryptedConnectedAt: new Date(Date.now()).toISOString(),
  });
  if (write(next)) trusted = next;
}

/** Whether at least one currently trusted phone has connected with encryption to this computer. */
export function hasTrustedOwnerKeyWithEncryptedConnection(): boolean {
  refresh();
  for (const entry of trusted.values()) {
    if (entry.encryptedConnectedAt !== undefined) return true;
  }
  return false;
}

export const ownerKeySessions = (thumbprint: string): ReadonlyArray<string> => {
  const key = normalize(thumbprint);
  return [...new Set([...(trusted.get(key)?.sessions ?? []), ...(sessionsByKey.get(key) ?? [])])];
};

/** The trusted key a session signed in with, if any. */
export function ownerKeyForSession(sessionId: string): string | undefined {
  refresh();
  for (const [key, entry] of trusted) if (entry.sessions.includes(sessionId)) return key;
  for (const [key, sessions] of sessionsByKey)
    if (trusted.has(key) && sessions.has(sessionId)) return key;
  return undefined;
}

const formatCode = (raw: string) => raw.match(/.{4}/gu)!.join("-");

/** Start adding a phone: a new code replaces any earlier one. */
export function startOwnerPhonePairing(): { readonly code: string; readonly expiresAt: string } {
  // 80 random bits as 16 base32 characters.
  let bits = BigInt(`0x${NodeCrypto.randomBytes(10).toString("hex")}`);
  let raw = "";
  for (let index = 0; index < 16; index++) {
    raw = ALPHABET[Number(bits & 31n)] + raw;
    bits >>= 5n;
  }
  const expiresAt = Date.now() + PAIRING_TTL_MS;
  pairing = { code: raw, expiresAt, tries: 0 };
  return { code: formatCode(raw), expiresAt: new Date(expiresAt).toISOString() };
}

export function currentOwnerPhonePairing():
  | { readonly code: string; readonly expiresAt: string }
  | undefined {
  if (pairing === undefined || Date.now() > pairing.expiresAt) return undefined;
  return { code: formatCode(pairing.code), expiresAt: new Date(pairing.expiresAt).toISOString() };
}

export function cancelOwnerPhonePairing(): void {
  pairing = undefined;
}

export type OwnerPhoneClaim = "trusted" | "no-code" | "wrong-code" | "save-failed";

/**
 * The phone's proof for its own session key. One code adds one phone, which replaces any other
 * only once the file with it is saved: a failed save leaves the old phone as it was.
 */
export function claimOwnerPhonePairing(
  thumbprint: string | undefined,
  proof: string,
): OwnerPhoneClaim {
  const key = normalize(thumbprint);
  if (key.length < MIN_THUMBPRINT) return "wrong-code";
  if (pairing === undefined || Date.now() > pairing.expiresAt) {
    pairing = undefined;
    return "no-code";
  }
  pairing.tries += 1;
  const expected = Buffer.from(ownerPhonePairingProof(pairing.code, key));
  const given = Buffer.from(proof.trim());
  const match = expected.length === given.length && NodeCrypto.timingSafeEqual(expected, given);
  if (!match) {
    if (pairing.tries >= PAIRING_TRIES) pairing = undefined;
    return "wrong-code";
  }
  pairing = undefined;
  refresh(true);
  return trustOnly(key, { encryptedConnected: true }) === "failed" ? "save-failed" : "trusted";
}

/** Makes `key` the one trusted phone. Already the only one: nothing is written or ended. */
function trustOnly(
  key: string,
  options?: { readonly encryptedConnected?: boolean },
): "unchanged" | "changed" | "failed" {
  const known = trusted.get(key);
  const encryptedConnectedAt =
    known?.encryptedConnectedAt ??
    (options?.encryptedConnected ? new Date(Date.now()).toISOString() : undefined);
  if (
    known !== undefined &&
    trusted.size === 1 &&
    known.encryptedConnectedAt === encryptedConnectedAt
  ) {
    return "unchanged";
  }
  const next = new Map([
    [
      key,
      {
        ...(known ?? { trustedAt: new Date(Date.now()).toISOString(), sessions: [] }),
        ...(encryptedConnectedAt !== undefined ? { encryptedConnectedAt } : {}),
      },
    ],
  ]);
  if (!write(next)) return "failed";
  adopt(next);
  return "changed";
}

/**
 * What the host reports to sync peers: its one phone, or null for none. Undefined when it has no
 * answer: a file that was never there or can't be read says nothing, and an older list with
 * several phones doesn't say which one stays.
 */
export function ownerPhoneForSync(): string | null | undefined {
  refresh();
  if (!fileKnown || unreadable || trusted.size > 1) return undefined;
  return [...trusted.keys()][0] ?? null;
}

/** Sync target side: trust exactly what the primary host said. The same phone again changes nothing. */
export function setOwnerPhoneFromMac(key: string | null): "unchanged" | "changed" | "failed" {
  refresh(true);
  if (key !== null) return trustOnly(key);
  if (trusted.size === 0 && !unreadable) return "unchanged";
  return clearOwnerKeys() ? "changed" : "failed";
}

/** Called whenever the trusted keys change, however they did. One listener: the Mac's sync. */
export function onOwnerPhoneChange(listener: () => void): () => void {
  changeListener = listener;
  return () => {
    if (changeListener === listener) changeListener = undefined;
  };
}

export function listOwnerKeys(): ReadonlyArray<TrustedOwnerKey> {
  refresh(true);
  return [...trusted].map(([thumbprint, { trustedAt }]) => ({
    thumbprint,
    label: labelFor(thumbprint),
    trustedAt,
  }));
}

/** Remove a phone. Returns whether the list no longer holds it. */
export function removeOwnerKey(thumbprint: string): boolean {
  const key = normalize(thumbprint);
  refresh(true);
  // A file that can't be read now may still hold it.
  if (!trusted.has(key)) return !unreadable;
  const next = new Map(trusted);
  next.delete(key);
  return writeFewer(next);
}

/** Remove every owner phone and cancel any open pairing code. Returns whether the list is now empty. */
export function clearOwnerKeys(): boolean {
  cancelOwnerPhonePairing();
  refresh(true);
  if (trusted.size === 0 && !unreadable) return true;
  return writeFewer(new Map());
}

/** Saves a list that trusts fewer phones. False when the file still holds the old one. */
function writeFewer(next: Map<string, Trusted>): boolean {
  // Listeners heard nothing while the file could not be read, so they hear of an empty list too.
  const wasUnreadable = unreadable;
  // A missing file trusts nothing, so when the shorter list can't be written, deleting the file
  // still removes the phone.
  if (!write(next)) {
    if (!removeFile()) return false;
    // The space that freed may be enough to record it across restarts. Not saved, the shorter
    // list holds for as long as the server runs.
    if (!write(next)) unsaved = true;
  }
  adopt(next, wasUnreadable);
  return true;
}

function removeFile(): boolean {
  if (file === undefined) return false;
  try {
    NodeFS.rmSync(file, { force: true });
    loadedStamp = fileStamp(file);
    checkedAt = Date.now();
    return true;
  } catch (cause) {
    process.emitWarning(`Could not remove trusted phone keys: ${String(cause)}`);
    return false;
  }
}

/**
 * Resolves when the key is not trusted: at once if it isn't now, else when it is removed,
 * revoked, or the file is deleted. Ask only for a connection that was given owner rights.
 */
export const ownerKeyRemoved = (thumbprint: string | undefined): Effect.Effect<void> =>
  Effect.suspend(() => {
    const key = normalize(thumbprint);
    if (!isTrustedOwnerKey(key)) return Effect.void;
    return Effect.callback<void>((resume) => {
      const listeners = removalListeners.get(key) ?? new Set<() => void>();
      const listener = () => resume(Effect.void);
      listeners.add(listener);
      removalListeners.set(key, listeners);
      watchWhileListening();
      return Effect.sync(() => {
        listeners.delete(listener);
        if (listeners.size === 0 && removalListeners.get(key) === listeners)
          removalListeners.delete(key);
      });
    });
  });

/** Tests only. */
export function resetTrustedOwnerKeysForTest(): void {
  removalListeners.clear();
  if (watchTimer !== undefined) clearInterval(watchTimer);
  watchTimer = undefined;
  file = undefined;
  trusted = new Map();
  pairing = undefined;
  sessionsByKey.clear();
  loadedStamp = "";
  checkedAt = 0;
  fileKnown = false;
  unreadable = false;
  unsaved = false;
  changeListener = undefined;
}
