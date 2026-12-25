// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Sealed browser profile storage runs outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { vaultServiceName } from "@t3tools/shared/browserPeer";
import { AsyncEntry } from "@napi-rs/keyring";
import { constVoid } from "effect/Function";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

/** Account name inside the existing per-stateDir OS secret service (`vaultServiceName`). */
export const OWNER_PROFILE_ROOT_KEY_ACCOUNT = "sshcode.preview.owner-profile.v1";

const SEALED_SUBDIR = ".sealed";
const QUARANTINE_SUBDIR = "quarantine";
const SNAPSHOT_SUFFIX = ".v1.sealed";
const COOKIE_DELTA_SUFFIX = ".v1.cookies.sealed";
const SEALED_VERSION = 1;
const SNAPSHOT_PURPOSE = "t3-owner-browser-profile";
const COOKIE_DELTA_PURPOSE = "t3-owner-browser-profile-cookies";
const HKDF_INFO_PREFIX = "t3-owner-browser-profile-v1\0";
const KEY_ID_PREFIX = "t3-owner-browser-profile-kid-v1\0";
const KEY_BYTES = 32;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KID_HEX_LEN = 16;
const BASE64URL_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_MAX_SEALED_PROFILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_COOKIE_DELTA_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LEGACY_LEVELDB_SCAN_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LEGACY_DISCOVERED_ORIGINS = 64;
const MAX_COOKIE_EXPIRES_SECONDS = 253_402_300_799; // 9999-12-31T23:59:59Z
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;

export class OwnerProfileStorageError extends Error {
  readonly code:
    | "invalid_profile"
    | "keyring_unavailable"
    | "missing_key"
    | "invalid_key"
    | "invalid_directory"
    | "corrupt_profile"
    | "size_limit"
    | "io_error";

  constructor(code: OwnerProfileStorageError["code"], message: string) {
    super(message);
    this.name = "OwnerProfileStorageError";
    this.code = code;
  }
}

export interface OwnerProfileKeyring {
  readonly get: (account: string) => Promise<string | null | undefined>;
  readonly set: (account: string, value: string) => Promise<void>;
  readonly delete?: (account: string) => Promise<void>;
}

/**
 * Connects to the existing OS secret service (`vaultServiceName(stateDir)`).
 * Native keyring failures can echo inputs, so every error is sanitized.
 */
export const createOsOwnerProfileKeyring = (stateDir: string): OwnerProfileKeyring => {
  const service = vaultServiceName(stateDir);
  return {
    get: async (account) => {
      try {
        const value = await new AsyncEntry(service, account).getPassword();
        return value ?? undefined;
      } catch {
        throw new OwnerProfileStorageError(
          "keyring_unavailable",
          "OS secret service is unavailable for owner browser profiles.",
        );
      }
    },
    set: async (account, value) => {
      try {
        await new AsyncEntry(service, account).setPassword(value);
      } catch {
        throw new OwnerProfileStorageError(
          "keyring_unavailable",
          "OS secret service is unavailable for owner browser profiles.",
        );
      }
    },
    delete: async (account) => {
      try {
        await new AsyncEntry(service, account).deleteCredential();
      } catch {
        throw new OwnerProfileStorageError(
          "keyring_unavailable",
          "OS secret service is unavailable for owner browser profiles.",
        );
      }
    },
  };
};

export interface SealedProfileCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: "Strict" | "Lax" | "None";
  readonly partitionKey?: string;
  readonly _crHasCrossSiteAncestor?: boolean;
}

export interface SealedProfileLocalStorageEntry {
  readonly name: string;
  readonly value: string;
}

export interface SealedProfileIndexedDBIndex {
  readonly name: string;
  readonly keyPath?: string;
  readonly keyPathArray?: ReadonlyArray<string>;
  readonly multiEntry: boolean;
  readonly unique: boolean;
}

export interface SealedProfileIndexedDBRecord {
  readonly key?: unknown;
  readonly keyEncoded?: unknown;
  readonly value?: unknown;
  readonly valueEncoded?: unknown;
}

export interface SealedProfileIndexedDBStore {
  readonly name: string;
  readonly autoIncrement: boolean;
  readonly keyPath?: string;
  readonly keyPathArray?: ReadonlyArray<string>;
  readonly records: ReadonlyArray<SealedProfileIndexedDBRecord>;
  readonly indexes: ReadonlyArray<SealedProfileIndexedDBIndex>;
}

export interface SealedProfileIndexedDBDatabase {
  readonly name: string;
  readonly version: number;
  readonly stores: ReadonlyArray<SealedProfileIndexedDBStore>;
}

export interface SealedProfileOrigin {
  readonly origin: string;
  readonly localStorage: ReadonlyArray<SealedProfileLocalStorageEntry>;
  readonly indexedDB?: ReadonlyArray<SealedProfileIndexedDBDatabase>;
}

export interface SealedProfileState {
  readonly cookies: ReadonlyArray<SealedProfileCookie>;
  readonly origins: ReadonlyArray<SealedProfileOrigin>;
}

export interface SaveSnapshotResult {
  readonly droppedIndexedDbCount: number;
  readonly droppedLocalStorageOriginCount: number;
  readonly omittedLossyIndexedDbCount: number;
}

export interface LoadedSealedProfile {
  readonly state: SealedProfileState;
  readonly seq: number;
  readonly sealedExists: boolean;
  readonly legacyExists: boolean;
  readonly legacyDirectory: string;
}

export type LegacyDiscoveryIncompleteReason =
  | "origin_cap"
  | "scan_byte_cap"
  | "compacted_leveldb"
  | "read_error";

export interface LegacyOriginDiscovery {
  readonly origins: ReadonlyArray<string>;
  readonly incomplete: boolean;
  readonly reasons: ReadonlyArray<LegacyDiscoveryIncompleteReason>;
}

export interface SealedOwnerProfileStore {
  readonly load: (profileId: string) => Promise<LoadedSealedProfile>;
  readonly save: (
    profileId: string,
    state: SealedProfileState,
    seq?: number,
  ) => Promise<SaveSnapshotResult>;
  /** A small file beside the snapshot. More cookies than it holds rewrite the snapshot instead. */
  readonly saveCookies: (
    profileId: string,
    cookies: ReadonlyArray<SealedProfileCookie>,
    seq: number,
  ) => Promise<void>;
  readonly clear: (profileId: string) => Promise<void>;
  readonly removeLegacyDirectory: (profileId: string) => Promise<void>;
  readonly quarantineLegacyDirectory: (profileId: string) => Promise<string | null>;
  readonly stateDigest: (state: SealedProfileState) => string;
  readonly cookieDigest: (cookies: ReadonlyArray<SealedProfileCookie>) => string;
  readonly dispose: () => void;
}

export interface SealedOwnerProfileStoreOptions {
  readonly profilesDir: string;
  readonly keyring: OwnerProfileKeyring;
  readonly now?: () => number;
  readonly maxSealedBytes?: number;
  readonly maxCookieDeltaBytes?: number;
}

interface SealedEnvelopeV1 {
  readonly v: 1;
  readonly alg: "A256GCM";
  readonly kdf: "HKDF-SHA256";
  readonly kid: string;
  readonly salt: string;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

interface SealedSnapshotPayloadV1 {
  readonly version: 1;
  readonly kind: "snapshot";
  readonly profileId: string;
  readonly seq: number;
  readonly updatedAt: number;
  readonly cookies: ReadonlyArray<SealedProfileCookie>;
  readonly origins: ReadonlyArray<SealedProfileOrigin>;
}

interface SealedCookieDeltaPayloadV1 {
  readonly version: 1;
  readonly kind: "cookies";
  readonly profileId: string;
  readonly seq: number;
  readonly updatedAt: number;
  readonly cookies: ReadonlyArray<SealedProfileCookie>;
}

const EMPTY_STATE: SealedProfileState = { cookies: [], origins: [] };

/**
 * Only non-empty, non-incognito profile IDs are eligible for persistent owner
 * storage. Case/whitespace variants of "incognito" are excluded as well.
 */
export const isPersistentOwnerProfileId = (profileId: string): boolean => {
  const trimmed = profileId.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== INCOGNITO_BROWSER_PROFILE_ID;
};

const profileHash = (profileId: string): string =>
  NodeCrypto.createHash("sha256").update(profileId, "utf8").digest("hex");

/**
 * Encodes a legacy Chromium profile directory path. Leading dots are always
 * percent-escaped so profile IDs like `.sealed`, `.`, or `..` can never collide
 * with internal hidden directories inside `profilesDir`.
 */
export const legacyProfileDirectoryPath = (profilesDir: string, profileId: string): string => {
  const encoded = encodeURIComponent(profileId);
  const safeName = encoded.startsWith(".")
    ? encoded.replace(/^\.+/, (dots) => "%2E".repeat(dots.length))
    : encoded;
  return NodePath.join(profilesDir, safeName);
};

export const sealedProfileFilePath = (profilesDir: string, profileId: string): string =>
  NodePath.join(profilesDir, SEALED_SUBDIR, `${profileHash(profileId)}${SNAPSHOT_SUFFIX}`);

export const sealedCookieDeltaFilePath = (profilesDir: string, profileId: string): string =>
  NodePath.join(profilesDir, SEALED_SUBDIR, `${profileHash(profileId)}${COOKIE_DELTA_SUFFIX}`);

export const quarantinedLegacyDirectoryPath = (profilesDir: string, profileId: string): string =>
  NodePath.join(profilesDir, SEALED_SUBDIR, QUARANTINE_SUBDIR, profileHash(profileId));

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as NodeJS.ErrnoException).code === code;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const normalizeHttpOrigin = (raw: string): string | null => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const parseSameSite = (value: unknown): "Strict" | "Lax" | "None" | null =>
  value === "Strict" || value === "Lax" || value === "None" ? value : null;

/**
 * Parses a persistent cookie for at-rest storage. Session cookies (`expires: -1`)
 * stay strictly in memory in the live Chromium context and are never persisted.
 */
const parsePersistentCookie = (value: unknown, nowSec: number): SealedProfileCookie | null => {
  if (!isRecord(value)) return null;
  const name = value.name;
  const cookieValue = value.value;
  const domain = value.domain;
  const path = value.path;
  const expires = value.expires;
  const httpOnly = value.httpOnly;
  const secure = value.secure;
  const sameSite = parseSameSite(value.sameSite);
  if (
    typeof name !== "string" ||
    typeof cookieValue !== "string" ||
    typeof domain !== "string" ||
    domain.length === 0 ||
    typeof path !== "string" ||
    !path.startsWith("/") ||
    typeof expires !== "number" ||
    !Number.isFinite(expires) ||
    typeof httpOnly !== "boolean" ||
    typeof secure !== "boolean" ||
    sameSite === null
  ) {
    return null;
  }
  // Never persist session cookies (expires === -1) or invalid/expired timestamps.
  if (expires <= 0 || expires > MAX_COOKIE_EXPIRES_SECONDS) return null;
  if (expires <= nowSec) return null;

  const partitionKey = value.partitionKey;
  if (partitionKey !== undefined && typeof partitionKey !== "string") return null;
  const hasCrossSiteAncestor = value._crHasCrossSiteAncestor;
  if (hasCrossSiteAncestor !== undefined && typeof hasCrossSiteAncestor !== "boolean") return null;

  // Preserve `domain` verbatim: host-only cookies carry no leading dot; domain
  // cookies start with `.`. Never rewrite or broaden a host-only cookie.
  return {
    name,
    value: cookieValue,
    domain,
    path,
    expires,
    httpOnly,
    secure,
    sameSite,
    ...(partitionKey !== undefined ? { partitionKey } : {}),
    ...(hasCrossSiteAncestor !== undefined
      ? { _crHasCrossSiteAncestor: hasCrossSiteAncestor }
      : {}),
  };
};

/**
 * Playwright's storageScript serializes non-plain objects without dedicated encoders
 * (Blob, File, CryptoKey, Map, Set, etc.) into `valueEncoded`/`keyEncoded` as `{ o: [], id }`,
 * whereas plain `{}` values stay trivial (`record.value`). Detect empty `o` nodes in encoded
 * payloads so corrupted `{}` replacements are never persisted or restored into IndexedDB.
 */
const hasLossyEncodedObject = (node: unknown, depth = 0): boolean => {
  if (depth > 64 || !isRecord(node)) return false;
  if (Array.isArray(node.o)) {
    if (node.o.length === 0) return true;
    for (const entry of node.o) {
      if (isRecord(entry) && hasLossyEncodedObject(entry.v, depth + 1)) return true;
    }
    return false;
  }
  if (Array.isArray(node.a)) {
    for (const item of node.a) {
      if (hasLossyEncodedObject(item, depth + 1)) return true;
    }
    return false;
  }
  return false;
};

/**
 * Playwright writes down neither `0` nor `""`, so a record kept under such a key comes without
 * it. Restoring that record fails, and with it every later start of the whole profile.
 */
const hasLostKey = (store: SealedProfileIndexedDBStore, record: SealedProfileIndexedDBRecord) =>
  store.keyPath === undefined && store.keyPathArray === undefined
    ? record.key === undefined && record.keyEncoded === undefined
    : record.value === undefined && record.valueEncoded === undefined;

export const isLossyIndexedDbDatabase = (db: SealedProfileIndexedDBDatabase): boolean => {
  for (const store of db.stores) {
    for (const record of store.records) {
      if (hasLostKey(store, record)) return true;
      if (record.keyEncoded !== undefined && hasLossyEncodedObject(record.keyEncoded)) return true;
      if (record.valueEncoded !== undefined && hasLossyEncodedObject(record.valueEncoded)) {
        return true;
      }
    }
  }
  return false;
};

const parseIndexedDBDatabase = (value: unknown): SealedProfileIndexedDBDatabase | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.name !== "string" ||
    typeof value.version !== "number" ||
    !Number.isInteger(value.version) ||
    value.version < 0 ||
    !Array.isArray(value.stores)
  ) {
    return null;
  }
  const stores: SealedProfileIndexedDBStore[] = [];
  for (const rawStore of value.stores) {
    if (!isRecord(rawStore)) return null;
    if (
      typeof rawStore.name !== "string" ||
      typeof rawStore.autoIncrement !== "boolean" ||
      !Array.isArray(rawStore.records) ||
      !Array.isArray(rawStore.indexes)
    ) {
      return null;
    }
    if (rawStore.keyPath !== undefined && typeof rawStore.keyPath !== "string") return null;
    if (rawStore.keyPathArray !== undefined && !isStringArray(rawStore.keyPathArray)) return null;
    const records: SealedProfileIndexedDBRecord[] = [];
    for (const rawRecord of rawStore.records) {
      if (!isRecord(rawRecord)) return null;
      records.push({
        ...("key" in rawRecord ? { key: rawRecord.key } : {}),
        ...("keyEncoded" in rawRecord ? { keyEncoded: rawRecord.keyEncoded } : {}),
        ...("value" in rawRecord ? { value: rawRecord.value } : {}),
        ...("valueEncoded" in rawRecord ? { valueEncoded: rawRecord.valueEncoded } : {}),
      });
    }
    const indexes: SealedProfileIndexedDBIndex[] = [];
    for (const rawIndex of rawStore.indexes) {
      if (!isRecord(rawIndex)) return null;
      if (
        typeof rawIndex.name !== "string" ||
        typeof rawIndex.multiEntry !== "boolean" ||
        typeof rawIndex.unique !== "boolean"
      ) {
        return null;
      }
      if (rawIndex.keyPath !== undefined && typeof rawIndex.keyPath !== "string") return null;
      if (rawIndex.keyPathArray !== undefined && !isStringArray(rawIndex.keyPathArray)) return null;
      indexes.push({
        name: rawIndex.name,
        ...(rawIndex.keyPath !== undefined ? { keyPath: rawIndex.keyPath } : {}),
        ...(rawIndex.keyPathArray !== undefined
          ? { keyPathArray: [...rawIndex.keyPathArray] }
          : {}),
        multiEntry: rawIndex.multiEntry,
        unique: rawIndex.unique,
      });
    }
    stores.push({
      name: rawStore.name,
      autoIncrement: rawStore.autoIncrement,
      ...(rawStore.keyPath !== undefined ? { keyPath: rawStore.keyPath } : {}),
      ...(rawStore.keyPathArray !== undefined ? { keyPathArray: [...rawStore.keyPathArray] } : {}),
      records,
      indexes,
    });
  }
  return { name: value.name, version: value.version, stores };
};

const parseOrigin = (value: unknown, onOmitLossyDb?: () => void): SealedProfileOrigin | null => {
  if (!isRecord(value)) return null;
  if (typeof value.origin !== "string" || !Array.isArray(value.localStorage)) return null;
  const origin = normalizeHttpOrigin(value.origin);
  if (!origin) return null;

  const localStorage: SealedProfileLocalStorageEntry[] = [];
  for (const entry of value.localStorage) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
      return null;
    }
    localStorage.push({ name: entry.name, value: entry.value });
  }
  localStorage.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let indexedDB: SealedProfileIndexedDBDatabase[] | undefined;
  if (value.indexedDB !== undefined) {
    if (!Array.isArray(value.indexedDB)) return null;
    indexedDB = [];
    for (const db of value.indexedDB) {
      const parsedDb = parseIndexedDBDatabase(db);
      if (!parsedDb) return null;
      if (isLossyIndexedDbDatabase(parsedDb)) {
        onOmitLossyDb?.();
        continue;
      }
      indexedDB.push(parsedDb);
    }
    indexedDB.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  if (localStorage.length === 0 && (!indexedDB || indexedDB.length === 0)) return null;

  return {
    origin,
    localStorage,
    ...(indexedDB && indexedDB.length > 0 ? { indexedDB } : {}),
  };
};

const cookieSortKey = (c: SealedProfileCookie): string =>
  JSON.stringify([c.domain, c.path, c.name, c.partitionKey ?? null]);

export const sanitizePersistentCookies = (
  cookies: ReadonlyArray<SealedProfileCookie>,
  nowMs = Date.now(),
): ReadonlyArray<SealedProfileCookie> => {
  const nowSec = Math.floor(nowMs / 1000);
  const result: SealedProfileCookie[] = [];
  for (const raw of cookies) {
    const parsed = parsePersistentCookie(raw, nowSec);
    if (parsed) result.push(parsed);
  }
  result.sort((a, b) => {
    const ka = cookieSortKey(a);
    const kb = cookieSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return result;
};

/**
 * Normalizes and prunes expired/session cookies, lossy IndexedDB databases, and
 * invalid/empty origins without altering cookie domain scoping (host-only vs `.domain`).
 */
export const sanitizeSealedProfileStateWithReport = (
  state: SealedProfileState,
  nowMs = Date.now(),
): { readonly state: SealedProfileState; readonly omittedLossyIndexedDbCount: number } => {
  const cookies = sanitizePersistentCookies(state.cookies, nowMs);
  let omittedLossyIndexedDbCount = 0;
  const originsByKey = new Map<string, SealedProfileOrigin>();
  for (const raw of state.origins) {
    const parsed = parseOrigin(raw, () => {
      omittedLossyIndexedDbCount += 1;
    });
    if (parsed) originsByKey.set(parsed.origin, parsed);
  }
  const origins = [...originsByKey.values()].sort((a, b) =>
    a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0,
  );
  return { state: { cookies, origins }, omittedLossyIndexedDbCount };
};

export const sanitizeSealedProfileState = (
  state: SealedProfileState,
  nowMs = Date.now(),
): SealedProfileState => sanitizeSealedProfileStateWithReport(state, nowMs).state;

const parseStrictCookies = (
  rawCookies: unknown,
  nowMs: number,
): ReadonlyArray<SealedProfileCookie> => {
  if (!Array.isArray(rawCookies)) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  const nowSec = Math.floor(nowMs / 1000);
  const cookies: SealedProfileCookie[] = [];
  for (const rawCookie of rawCookies) {
    // Validate structural integrity (excluding session cookies) before pruning expired ones.
    const structural = parsePersistentCookie(rawCookie, 0);
    if (!structural) {
      throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
    }
    if (structural.expires > nowSec) cookies.push(structural);
  }
  cookies.sort((a, b) => {
    const ka = cookieSortKey(a);
    const kb = cookieSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return cookies;
};

const parseStrictSnapshotPayload = (
  raw: unknown,
  expectedProfileId: string,
  nowMs: number,
): { readonly state: SealedProfileState; readonly seq: number } => {
  if (!isRecord(raw)) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  const kind = raw.kind === undefined ? "snapshot" : raw.kind;
  const seq = raw.seq === undefined ? 0 : raw.seq;
  if (
    raw.version !== SEALED_VERSION ||
    kind !== "snapshot" ||
    raw.profileId !== expectedProfileId ||
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 0 ||
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt) ||
    !Array.isArray(raw.origins)
  ) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }

  const cookies = parseStrictCookies(raw.cookies, nowMs);
  const origins: SealedProfileOrigin[] = [];
  for (const rawOrigin of raw.origins) {
    const parsedOrigin = parseOrigin(rawOrigin);
    if (!parsedOrigin) {
      throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
    }
    origins.push(parsedOrigin);
  }
  origins.sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0));

  return { state: { cookies, origins }, seq };
};

const parseStrictCookieDeltaPayload = (
  raw: unknown,
  expectedProfileId: string,
  nowMs: number,
): { readonly cookies: ReadonlyArray<SealedProfileCookie>; readonly seq: number } => {
  if (!isRecord(raw)) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser cookie delta.");
  }
  if (
    raw.version !== SEALED_VERSION ||
    raw.kind !== "cookies" ||
    raw.profileId !== expectedProfileId ||
    typeof raw.seq !== "number" ||
    !Number.isInteger(raw.seq) ||
    raw.seq < 0 ||
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt)
  ) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser cookie delta.");
  }
  return { cookies: parseStrictCookies(raw.cookies, nowMs), seq: raw.seq };
};

const decodeBase64UrlExact = (value: unknown, expectedBytes: number): Buffer | null => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength !== expectedBytes) return null;
  if (decoded.toString("base64url") !== value) return null;
  return decoded;
};

const parseEnvelope = (
  text: string,
): {
  readonly kid: string | undefined;
  readonly salt: Buffer;
  readonly saltB64: string;
  readonly iv: Buffer;
  readonly tag: Buffer;
  readonly ct: Buffer;
} => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  if (!isRecord(parsed)) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  if (parsed.v !== SEALED_VERSION || parsed.alg !== "A256GCM" || parsed.kdf !== "HKDF-SHA256") {
    throw new OwnerProfileStorageError("corrupt_profile", "Unsupported sealed browser profile.");
  }
  let kid: string | undefined;
  if (parsed.kid !== undefined) {
    if (typeof parsed.kid !== "string" || !/^[0-9a-f]{16}$/.test(parsed.kid)) {
      throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
    }
    kid = parsed.kid;
  }
  const salt = decodeBase64UrlExact(parsed.salt, SALT_BYTES);
  const iv = decodeBase64UrlExact(parsed.iv, IV_BYTES);
  const tag = decodeBase64UrlExact(parsed.tag, TAG_BYTES);
  if (
    !salt ||
    !iv ||
    !tag ||
    typeof parsed.ct !== "string" ||
    // Never `/^[...]+$/` here: it throws on a profile over 4 MB, see base64BodyEnd.
    /[^A-Za-z0-9_-]/.test(parsed.ct)
  ) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  const ct = Buffer.from(parsed.ct, "base64url");
  if (ct.byteLength === 0 || ct.toString("base64url") !== parsed.ct) {
    throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
  }
  return { kid, salt, saltB64: parsed.salt as string, iv, tag, ct };
};

const checkUid = (stat: NodeFS.Stats): boolean => {
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
};

const ensurePrivateDirectory = async (dir: string): Promise<void> => {
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !checkUid(stat)) {
    throw new OwnerProfileStorageError(
      "invalid_directory",
      "Invalid private browser profile directory.",
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    await NodeFSP.chmod(dir, 0o700);
    const after = await NodeFSP.lstat(dir);
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      !checkUid(after) ||
      (after.mode & 0o077) !== 0
    ) {
      throw new OwnerProfileStorageError(
        "invalid_directory",
        "Could not secure browser profile directory.",
      );
    }
  }
};

const readPrivateSealedFile = async (
  filePath: string,
  maxBytes: number,
): Promise<string | null> => {
  const flags = O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(filePath, flags);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw new OwnerProfileStorageError(
      "corrupt_profile",
      "Could not open sealed browser profile safely.",
    );
  }
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !checkUid(stat) ||
      (stat.mode & 0o077) !== 0 ||
      stat.size <= 0
    ) {
      throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile file.");
    }
    if (stat.size > maxBytes) {
      throw new OwnerProfileStorageError(
        "size_limit",
        "Sealed browser profile exceeds maximum size.",
      );
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
};

const writeAtomicPrivateFile = async (
  dir: string,
  targetPath: string,
  content: string,
  maxBytes: number,
): Promise<void> => {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength > maxBytes) {
    throw new OwnerProfileStorageError(
      "size_limit",
      "Sealed browser profile exceeds maximum size.",
    );
  }
  const tempPath = NodePath.join(dir, `.${NodeCrypto.randomUUID()}.tmp`);
  const handle = await NodeFSP.open(tempPath, "wx", 0o600);
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(tempPath, targetPath);
    // Best-effort parent directory fsync for rename durability across power loss.
    const dirHandle = await NodeFSP.open(dir, O_RDONLY | (O_NOFOLLOW ?? 0)).catch(() => undefined);
    if (dirHandle) {
      try {
        await dirHandle.sync().catch(constVoid);
      } finally {
        await dirHandle.close().catch(constVoid);
      }
    }
  } catch (error) {
    await NodeFSP.unlink(tempPath).catch(constVoid);
    if (error instanceof OwnerProfileStorageError) throw error;
    throw new OwnerProfileStorageError("io_error", "Could not persist sealed browser profile.");
  }
};

const parseIndexedDbDirOrigin = (entryName: string): string | null => {
  // Chromium names IndexedDB directories `<scheme>_<host>_<port>.indexeddb.leveldb`.
  const match = /^(https?)_(.+)_(\d+)\.indexeddb\.leveldb$/i.exec(entryName);
  if (!match) return null;
  const scheme = match[1]!.toLowerCase();
  const rawHost = match[2]!;
  const port = Number(match[3]!);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  const defaultPort = scheme === "https" ? 443 : 80;
  const candidate =
    port === 0 || port === defaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
  return normalizeHttpOrigin(candidate);
};

/**
 * Discovers `http://` / `https://` origins stored in a legacy Chromium user-data
 * directory (`Default/IndexedDB` and `Default/Local Storage/leveldb`) and reports
 * whether discovery may be incomplete (e.g. compacted `.ldb` tables or scan/origin caps).
 */
export const discoverLegacyProfileOrigins = async (
  legacyDir: string,
  limits?: {
    readonly maxOrigins?: number;
    readonly maxScanBytes?: number;
  },
): Promise<LegacyOriginDiscovery> => {
  const maxOrigins = limits?.maxOrigins ?? DEFAULT_MAX_LEGACY_DISCOVERED_ORIGINS;
  const maxScanBytes = limits?.maxScanBytes ?? DEFAULT_MAX_LEGACY_LEVELDB_SCAN_BYTES;
  const origins = new Set<string>();
  const reasons = new Set<LegacyDiscoveryIncompleteReason>();

  const addOrigin = (candidate: string | null) => {
    if (!candidate) return;
    if (origins.has(candidate)) return;
    if (origins.size >= maxOrigins) {
      reasons.add("origin_cap");
      return;
    }
    origins.add(candidate);
  };

  const indexedDbDir = NodePath.join(legacyDir, "Default", "IndexedDB");
  const idbEntries = await NodeFSP.readdir(indexedDbDir, { withFileTypes: true }).catch((error) => {
    if (!isErrno(error, "ENOENT")) reasons.add("read_error");
    return [];
  });
  for (const entry of idbEntries) {
    if (!entry.isDirectory()) continue;
    addOrigin(parseIndexedDbDirOrigin(entry.name));
  }

  const localStorageDir = NodePath.join(legacyDir, "Default", "Local Storage", "leveldb");
  const lsEntries = await NodeFSP.readdir(localStorageDir, { withFileTypes: true }).catch(
    (error) => {
      if (!isErrno(error, "ENOENT")) reasons.add("read_error");
      return [];
    },
  );
  let scannedBytes = 0;
  const originPattern =
    /(?:_|META:)(https?:\/\/(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?)/g;
  for (const entry of lsEntries) {
    if (!entry.isFile() || (!entry.name.endsWith(".ldb") && !entry.name.endsWith(".log"))) continue;
    // Compacted LevelDB .ldb tables use Snappy/prefix compression; regex scanning cannot prove completeness.
    if (entry.name.endsWith(".ldb")) reasons.add("compacted_leveldb");
    const filePath = NodePath.join(localStorageDir, entry.name);
    const handle = await NodeFSP.open(
      filePath,
      O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0),
    ).catch(() => {
      reasons.add("read_error");
      return undefined;
    });
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !checkUid(stat)) {
        reasons.add("read_error");
        continue;
      }
      if (scannedBytes >= maxScanBytes) {
        if (stat.size > 0) reasons.add("scan_byte_cap");
        continue;
      }
      const remaining = maxScanBytes - scannedBytes;
      if (stat.size > remaining) reasons.add("scan_byte_cap");
      const toRead = Math.min(stat.size, remaining);
      if (toRead <= 0) continue;
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, 0);
      scannedBytes += bytesRead;
      const latin1 = buf.subarray(0, bytesRead).toString("latin1");
      originPattern.lastIndex = 0;
      for (const match of latin1.matchAll(originPattern)) {
        addOrigin(normalizeHttpOrigin(match[1]!));
      }
    } finally {
      await handle.close().catch(constVoid);
    }
  }

  return {
    origins: [...origins].sort(),
    incomplete: reasons.size > 0,
    reasons: [...reasons],
  };
};

const jsonByteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

const base64UrlLength = (bytes: number): number => Math.ceil((bytes * 4) / 3);

/**
 * `JSON.stringify(SealedEnvelopeV1)` minus its ciphertext. Every field but `ct` has a fixed
 * length, and AES-GCM ciphertext is exactly as long as its plaintext.
 */
const SEALED_ENVELOPE_OVERHEAD_BYTES = jsonByteLength({
  v: SEALED_VERSION,
  alg: "A256GCM",
  kdf: "HKDF-SHA256",
  kid: "0".repeat(KID_HEX_LEN),
  salt: "A".repeat(base64UrlLength(SALT_BYTES)),
  iv: "A".repeat(base64UrlLength(IV_BYTES)),
  tag: "A".repeat(base64UrlLength(TAG_BYTES)),
  ct: "",
} satisfies SealedEnvelopeV1);

/** Bytes of the sealed envelope `encryptPayload` writes for a plaintext of this many bytes. */
const sealedEnvelopeBytes = (plaintextBytes: number): number =>
  SEALED_ENVELOPE_OVERHEAD_BYTES + base64UrlLength(plaintextBytes);

/** Between an origin's localStorage and its databases. */
const INDEXED_DB_KEY_BYTES = ',"indexedDB":'.length;

const arrayJsonBytes = (itemBytes: number, count: number): number =>
  2 + itemBytes + Math.max(0, count - 1);

/**
 * For a snapshot that does not fit: drops the largest IndexedDB databases first, then the
 * largest localStorage origins, until `fits` accepts the JSON byte length of the remaining
 * origins, so cookies and sign-outs can always persist. Each database and localStorage list
 * is serialized once and the remaining length is kept as a running sum, so the work stays
 * linear in the profile size and the caller encrypts only the result.
 */
const fitSnapshotWithinCap = (
  state: SealedProfileState,
  fits: (originsJsonBytes: number) => boolean,
): {
  readonly state: SealedProfileState;
  readonly droppedIndexedDbCount: number;
  readonly droppedLocalStorageOriginCount: number;
} => {
  // Clone mutable origin structures so we can prune largest entries deterministically.
  const origins = state.origins.map((origin) => ({
    origin: origin.origin,
    localStorage: [...origin.localStorage],
    indexedDB: origin.indexedDB ? [...origin.indexedDB] : [],
  }));

  let droppedIndexedDbCount = 0;
  let droppedLocalStorageOriginCount = 0;

  const currentState = (): SealedProfileState => ({
    cookies: state.cookies,
    origins: origins
      .filter((origin) => origin.localStorage.length > 0 || origin.indexedDB.length > 0)
      .map((origin) => ({
        origin: origin.origin,
        localStorage: origin.localStorage,
        ...(origin.indexedDB.length > 0 ? { indexedDB: origin.indexedDB } : {}),
      })),
  });

  // The byte length of `JSON.stringify(currentState().origins)`, kept as parts.
  const dbBytes = new Map<SealedProfileIndexedDBDatabase, number>();
  const shellBytes = origins.map((origin) =>
    jsonByteLength({ origin: origin.origin, localStorage: [] }),
  );
  const localStorageBytes = origins.map((origin) => jsonByteLength(origin.localStorage));
  const indexedDbBytes = origins.map((origin) => {
    let total = 0;
    for (const db of origin.indexedDB) {
      const size = jsonByteLength(db);
      dbBytes.set(db, size);
      total += size;
    }
    return total;
  });
  const originBytes = (idx: number): number => {
    const origin = origins[idx]!;
    if (origin.localStorage.length === 0 && origin.indexedDB.length === 0) return 0;
    return (
      shellBytes[idx]! -
      2 +
      localStorageBytes[idx]! +
      (origin.indexedDB.length > 0
        ? INDEXED_DB_KEY_BYTES + arrayJsonBytes(indexedDbBytes[idx]!, origin.indexedDB.length)
        : 0)
    );
  };
  let keptOrigins = 0;
  let keptOriginBytes = 0;
  for (let i = 0; i < origins.length; i += 1) {
    const bytes = originBytes(i);
    if (bytes > 0) keptOrigins += 1;
    keptOriginBytes += bytes;
  }
  const prune = (idx: number, drop: () => void): boolean => {
    const before = originBytes(idx);
    drop();
    const after = originBytes(idx);
    keptOriginBytes += after - before;
    if (before > 0 && after === 0) keptOrigins -= 1;
    return fits(arrayJsonBytes(keptOriginBytes, keptOrigins));
  };

  // Tier 1: drop largest IndexedDB databases one at a time.
  const idbCandidates: Array<{ originIdx: number; dbName: string; size: number }> = [];
  for (let i = 0; i < origins.length; i += 1) {
    for (const db of origins[i]!.indexedDB) {
      idbCandidates.push({ originIdx: i, dbName: db.name, size: dbBytes.get(db)! });
    }
  }
  idbCandidates.sort((a, b) => b.size - a.size);
  for (const candidate of idbCandidates) {
    const target = origins[candidate.originIdx]!;
    const idx = target.indexedDB.findIndex((db) => db.name === candidate.dbName);
    if (idx === -1) continue;
    droppedIndexedDbCount += 1;
    const fitted = prune(candidate.originIdx, () => {
      const [removed] = target.indexedDB.splice(idx, 1);
      indexedDbBytes[candidate.originIdx]! -= dbBytes.get(removed!)!;
    });
    if (fitted) {
      return { state: currentState(), droppedIndexedDbCount, droppedLocalStorageOriginCount };
    }
  }

  // Tier 2: drop largest localStorage origins one at a time.
  const lsCandidates = origins
    .map((origin, idx) => ({
      originIdx: idx,
      size: origin.localStorage.length > 0 ? localStorageBytes[idx]! : 0,
    }))
    .filter((entry) => entry.size > 0)
    .sort((a, b) => b.size - a.size);
  for (const candidate of lsCandidates) {
    droppedLocalStorageOriginCount += 1;
    const fitted = prune(candidate.originIdx, () => {
      origins[candidate.originIdx]!.localStorage = [];
      localStorageBytes[candidate.originIdx] = 2;
    });
    if (fitted) {
      return { state: currentState(), droppedIndexedDbCount, droppedLocalStorageOriginCount };
    }
  }

  // Tier 3: cookies only still exceeded cap -> fail visibly.
  throw new OwnerProfileStorageError(
    "size_limit",
    "Sealed browser profile exceeds maximum size even after omitting site storage.",
  );
};

export const createSealedOwnerProfileStore = (
  options: SealedOwnerProfileStoreOptions,
): SealedOwnerProfileStore => {
  const { profilesDir, keyring } = options;
  const now = options.now ?? Date.now;
  const maxSealedBytes = options.maxSealedBytes ?? DEFAULT_MAX_SEALED_PROFILE_BYTES;
  const maxCookieDeltaBytes = options.maxCookieDeltaBytes ?? DEFAULT_MAX_COOKIE_DELTA_BYTES;
  const sealedDir = NodePath.join(profilesDir, SEALED_SUBDIR);
  const quarantineDir = NodePath.join(sealedDir, QUARANTINE_SUBDIR);
  const resolvedSealedDir = NodePath.resolve(sealedDir);
  const scopeHash = NodeCrypto.createHash("sha256")
    .update(NodePath.resolve(profilesDir), "utf8")
    .digest("hex");
  const digestSalt = NodeCrypto.randomBytes(32);

  let cachedRootKey: Buffer | null = null;
  let pendingRootKey: Promise<Buffer> | null = null;

  const assertProfileId = (profileId: string) => {
    if (!isPersistentOwnerProfileId(profileId)) {
      throw new OwnerProfileStorageError(
        "invalid_profile",
        "Only persistent owner browser profiles may use sealed storage.",
      );
    }
  };

  const assertSafeLegacyPath = (legacyDir: string) => {
    const resolvedLegacy = NodePath.resolve(legacyDir);
    if (
      resolvedLegacy === resolvedSealedDir ||
      resolvedLegacy.startsWith(`${resolvedSealedDir}${NodePath.sep}`)
    ) {
      throw new OwnerProfileStorageError(
        "invalid_directory",
        "Legacy profile path collides with sealed profile storage.",
      );
    }
  };

  const computeKeyId = (rootKey: Buffer): string =>
    NodeCrypto.createHash("sha256")
      .update(KEY_ID_PREFIX, "utf8")
      .update(rootKey)
      .digest("hex")
      .slice(0, KID_HEX_LEN);

  const parseKeyString = (raw: string): Buffer => {
    if (!BASE64URL_KEY_PATTERN.test(raw)) {
      throw new OwnerProfileStorageError(
        "invalid_key",
        "Stored owner browser profile key is malformed.",
      );
    }
    const decoded = Buffer.from(raw, "base64url");
    if (decoded.byteLength !== KEY_BYTES) {
      throw new OwnerProfileStorageError(
        "invalid_key",
        "Stored owner browser profile key is malformed.",
      );
    }
    return decoded;
  };

  const missingKeyError = () =>
    new OwnerProfileStorageError(
      "missing_key",
      "Owner browser profile encryption key is missing from the OS secret service. Unlock or restore the OS keyring, or clear this profile in Settings > Browser & devices to start fresh.",
    );

  const ensureRootKey = (allowCreate: boolean): Promise<Buffer> => {
    if (cachedRootKey) return Promise.resolve(cachedRootKey);
    if (pendingRootKey) return pendingRootKey;
    let init: Promise<Buffer> | null = null;
    init = (async () => {
      try {
        const existing = await keyring.get(OWNER_PROFILE_ROOT_KEY_ACCOUNT);
        if (existing !== null && existing !== undefined) {
          const key = parseKeyString(existing);
          cachedRootKey = key;
          return key;
        }
        // Fail closed when the profile being opened already has sealed data on disk;
        // brand-new profiles without sealed files can initialize a fresh key so
        // orphaned files from removed profiles cannot permanently brick new profiles.
        if (!allowCreate) {
          throw missingKeyError();
        }
        const fresh = NodeCrypto.randomBytes(KEY_BYTES);
        const encoded = fresh.toString("base64url");
        await keyring.set(OWNER_PROFILE_ROOT_KEY_ACCOUNT, encoded);
        cachedRootKey = fresh;
        return fresh;
      } finally {
        if (pendingRootKey === init) pendingRootKey = null;
      }
    })();
    pendingRootKey = init;
    return init;
  };

  const deriveProfileKey = (rootKey: Buffer, profileId: string, salt: Buffer): Buffer =>
    Buffer.from(
      NodeCrypto.hkdfSync(
        "sha256",
        rootKey,
        salt,
        Buffer.from(`${HKDF_INFO_PREFIX}${profileId}`, "utf8"),
        KEY_BYTES,
      ),
    );

  const buildAad = (
    purpose: string,
    profileId: string,
    saltB64: string,
    kid: string | undefined,
  ): Buffer =>
    Buffer.from(
      JSON.stringify({
        v: SEALED_VERSION,
        purpose,
        scope: scopeHash,
        profileId,
        ...(kid !== undefined ? { kid } : {}),
        salt: saltB64,
      }),
      "utf8",
    );

  const encryptPayload = (
    rootKey: Buffer,
    purpose: string,
    profileId: string,
    payloadJson: string,
  ): string => {
    const kid = computeKeyId(rootKey);
    const salt = NodeCrypto.randomBytes(SALT_BYTES);
    const saltB64 = salt.toString("base64url");
    const iv = NodeCrypto.randomBytes(IV_BYTES);
    const derivedKey = deriveProfileKey(rootKey, profileId, salt);
    const plaintext = Buffer.from(payloadJson, "utf8");
    try {
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", derivedKey, iv);
      cipher.setAAD(buildAad(purpose, profileId, saltB64, kid));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      const envelope: SealedEnvelopeV1 = {
        v: SEALED_VERSION,
        alg: "A256GCM",
        kdf: "HKDF-SHA256",
        kid,
        salt: saltB64,
        iv: iv.toString("base64url"),
        tag: tag.toString("base64url"),
        ct: ciphertext.toString("base64url"),
      };
      return JSON.stringify(envelope);
    } finally {
      derivedKey.fill(0);
      plaintext.fill(0);
    }
  };

  const decryptEnvelope = (
    rootKey: Buffer,
    purpose: string,
    profileId: string,
    envelopeText: string,
  ): unknown => {
    const { kid, salt, saltB64, iv, tag, ct } = parseEnvelope(envelopeText);
    if (kid !== undefined && kid !== computeKeyId(rootKey)) {
      throw missingKeyError();
    }
    const derivedKey = deriveProfileKey(rootKey, profileId, salt);
    let plaintext: Buffer | undefined;
    try {
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", derivedKey, iv);
      decipher.setAAD(buildAad(purpose, profileId, saltB64, kid));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
      } catch {
        throw new OwnerProfileStorageError("corrupt_profile", "Invalid sealed browser profile.");
      }
    } catch (error) {
      if (error instanceof OwnerProfileStorageError) throw error;
      throw new OwnerProfileStorageError(
        "corrupt_profile",
        "Could not authenticate sealed browser profile.",
      );
    } finally {
      derivedKey.fill(0);
      plaintext?.fill(0);
    }
  };

  const checkLegacyDirectory = async (legacyDir: string): Promise<boolean> => {
    assertSafeLegacyPath(legacyDir);
    try {
      const stat = await NodeFSP.lstat(legacyDir);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !checkUid(stat)) {
        throw new OwnerProfileStorageError(
          "invalid_directory",
          "Invalid legacy browser profile directory.",
        );
      }
      return true;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      if (error instanceof OwnerProfileStorageError) throw error;
      throw new OwnerProfileStorageError(
        "io_error",
        "Could not inspect legacy browser profile directory.",
      );
    }
  };

  const cookieDigest = (cookies: ReadonlyArray<SealedProfileCookie>): string => {
    const normalized = sanitizePersistentCookies(cookies, now());
    return NodeCrypto.createHmac("sha256", digestSalt)
      .update(JSON.stringify(normalized), "utf8")
      .digest("hex");
  };

  const stateDigest = (state: SealedProfileState): string => {
    const normalized = sanitizeSealedProfileState(state, now());
    return NodeCrypto.createHmac("sha256", digestSalt)
      .update(JSON.stringify(normalized), "utf8")
      .digest("hex");
  };

  const store: SealedOwnerProfileStore = {
    load: async (profileId) => {
      assertProfileId(profileId);
      await ensurePrivateDirectory(profilesDir);
      await ensurePrivateDirectory(sealedDir);
      const snapshotPath = sealedProfileFilePath(profilesDir, profileId);
      const cookieDeltaPath = sealedCookieDeltaFilePath(profilesDir, profileId);
      const legacyDirectory = legacyProfileDirectoryPath(profilesDir, profileId);
      const legacyExists = await checkLegacyDirectory(legacyDirectory);

      const snapshotText = await readPrivateSealedFile(snapshotPath, maxSealedBytes);
      const cookieDeltaText = await readPrivateSealedFile(cookieDeltaPath, maxCookieDeltaBytes);

      if (snapshotText === null && cookieDeltaText === null) {
        await ensureRootKey(true);
        return {
          state: EMPTY_STATE,
          seq: 0,
          sealedExists: false,
          legacyExists,
          legacyDirectory,
        };
      }

      const rootKey = await ensureRootKey(false);
      const snapshot = snapshotText
        ? parseStrictSnapshotPayload(
            decryptEnvelope(rootKey, SNAPSHOT_PURPOSE, profileId, snapshotText),
            profileId,
            now(),
          )
        : null;
      const cookieDelta = cookieDeltaText
        ? parseStrictCookieDeltaPayload(
            decryptEnvelope(rootKey, COOKIE_DELTA_PURPOSE, profileId, cookieDeltaText),
            profileId,
            now(),
          )
        : null;

      if (snapshot && cookieDelta) {
        if (cookieDelta.seq > snapshot.seq) {
          return {
            state: { cookies: cookieDelta.cookies, origins: snapshot.state.origins },
            seq: cookieDelta.seq,
            sealedExists: true,
            legacyExists,
            legacyDirectory,
          };
        }
        return {
          state: snapshot.state,
          seq: snapshot.seq,
          sealedExists: true,
          legacyExists,
          legacyDirectory,
        };
      }
      if (snapshot) {
        return {
          state: snapshot.state,
          seq: snapshot.seq,
          sealedExists: true,
          legacyExists,
          legacyDirectory,
        };
      }
      return {
        state: { cookies: cookieDelta!.cookies, origins: [] },
        seq: cookieDelta!.seq,
        sealedExists: true,
        legacyExists,
        legacyDirectory,
      };
    },

    save: async (profileId, state, seq = 0) => {
      assertProfileId(profileId);
      await ensurePrivateDirectory(profilesDir);
      await ensurePrivateDirectory(sealedDir);
      await ensureRootKey(true);
      const { state: sanitized, omittedLossyIndexedDbCount } = sanitizeSealedProfileStateWithReport(
        state,
        now(),
      );
      const updatedAt = now();
      const payloadJson = (candidate: SealedProfileState): string =>
        JSON.stringify({
          version: SEALED_VERSION,
          kind: "snapshot",
          profileId,
          seq,
          updatedAt,
          cookies: candidate.cookies,
          origins: candidate.origins,
        } satisfies SealedSnapshotPayloadV1);
      const fits = (plaintextBytes: number) =>
        sealedEnvelopeBytes(plaintextBytes) <= maxSealedBytes;
      // A large profile takes a few whole passes; other chats run between them.
      let plaintext = payloadJson(sanitized);
      let dropped = { droppedIndexedDbCount: 0, droppedLocalStorageOriginCount: 0 };
      if (!fits(Buffer.byteLength(plaintext, "utf8"))) {
        plaintext = "";
        await NodeTimersPromises.setImmediate();
        // `origins` is the payload's last field: its `[]` is where the remaining origins go.
        const withoutOrigins =
          Buffer.byteLength(payloadJson({ cookies: sanitized.cookies, origins: [] }), "utf8") - 2;
        const fitted = fitSnapshotWithinCap(sanitized, (originsJsonBytes) =>
          fits(withoutOrigins + originsJsonBytes),
        );
        await NodeTimersPromises.setImmediate();
        plaintext = payloadJson(fitted.state);
        dropped = fitted;
      }
      await NodeTimersPromises.setImmediate();
      // Taken after the yields: `dispose` zeroes the cached key.
      const rootKey = await ensureRootKey(true);
      const envelope = encryptPayload(rootKey, SNAPSHOT_PURPOSE, profileId, plaintext);
      const targetPath = sealedProfileFilePath(profilesDir, profileId);
      await writeAtomicPrivateFile(sealedDir, targetPath, envelope, maxSealedBytes);
      // Remove any older cookie delta superseded by this higher-seq snapshot.
      await NodeFSP.rm(sealedCookieDeltaFilePath(profilesDir, profileId), { force: true }).catch(
        constVoid,
      );
      return {
        droppedIndexedDbCount: dropped.droppedIndexedDbCount,
        droppedLocalStorageOriginCount: dropped.droppedLocalStorageOriginCount,
        omittedLossyIndexedDbCount,
      };
    },

    saveCookies: async (profileId, cookies, seq) => {
      assertProfileId(profileId);
      await ensurePrivateDirectory(profilesDir);
      await ensurePrivateDirectory(sealedDir);
      const rootKey = await ensureRootKey(true);
      const payload: SealedCookieDeltaPayloadV1 = {
        version: SEALED_VERSION,
        kind: "cookies",
        profileId,
        seq,
        updatedAt: now(),
        cookies: sanitizePersistentCookies(cookies, now()),
      };
      const plaintext = JSON.stringify(payload);
      if (sealedEnvelopeBytes(Buffer.byteLength(plaintext, "utf8")) > maxCookieDeltaBytes) {
        const saved = await store.load(profileId);
        if (saved.sealedExists && seq <= saved.seq) return;
        await store.save(profileId, { cookies, origins: saved.state.origins }, seq);
        return;
      }
      const envelope = encryptPayload(rootKey, COOKIE_DELTA_PURPOSE, profileId, plaintext);
      const targetPath = sealedCookieDeltaFilePath(profilesDir, profileId);
      await writeAtomicPrivateFile(sealedDir, targetPath, envelope, maxCookieDeltaBytes);
    },

    clear: async (profileId) => {
      if (!isPersistentOwnerProfileId(profileId)) return;
      await NodeFSP.rm(sealedProfileFilePath(profilesDir, profileId), { force: true });
      await NodeFSP.rm(sealedCookieDeltaFilePath(profilesDir, profileId), { force: true });
      const legacyDirectory = legacyProfileDirectoryPath(profilesDir, profileId);
      assertSafeLegacyPath(legacyDirectory);
      try {
        const stat = await NodeFSP.lstat(legacyDirectory);
        if (!stat.isSymbolicLink() && stat.isDirectory() && checkUid(stat)) {
          await NodeFSP.rm(legacyDirectory, { recursive: true, force: true });
        }
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
      }
      const hashPrefix = profileHash(profileId);
      const quarantineEntries = await NodeFSP.readdir(quarantineDir).catch((error) => {
        if (isErrno(error, "ENOENT")) return [];
        throw error;
      });
      for (const entry of quarantineEntries) {
        if (entry !== hashPrefix && !entry.startsWith(`${hashPrefix}.`)) continue;
        const quarantined = NodePath.join(quarantineDir, entry);
        try {
          const stat = await NodeFSP.lstat(quarantined);
          if (!stat.isSymbolicLink() && stat.isDirectory() && checkUid(stat)) {
            await NodeFSP.rm(quarantined, { recursive: true, force: true });
          }
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
      }
    },

    removeLegacyDirectory: async (profileId) => {
      assertProfileId(profileId);
      const legacyDirectory = legacyProfileDirectoryPath(profilesDir, profileId);
      const exists = await checkLegacyDirectory(legacyDirectory);
      if (exists) {
        await NodeFSP.rm(legacyDirectory, { recursive: true, force: true });
      }
    },

    quarantineLegacyDirectory: async (profileId) => {
      assertProfileId(profileId);
      const legacyDirectory = legacyProfileDirectoryPath(profilesDir, profileId);
      const exists = await checkLegacyDirectory(legacyDirectory);
      if (!exists) return null;
      await ensurePrivateDirectory(sealedDir);
      await ensurePrivateDirectory(quarantineDir);
      const destination = quarantinedLegacyDirectoryPath(profilesDir, profileId);
      // Preserve an existing quarantine copy if one already exists instead of overwriting it.
      const existingDestination = await NodeFSP.lstat(destination).catch((error) => {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
      });
      const target =
        existingDestination === null ? destination : `${destination}.${NodeCrypto.randomUUID()}`;
      await NodeFSP.chmod(legacyDirectory, 0o700).catch(constVoid);
      await NodeFSP.rename(legacyDirectory, target);
      await NodeFSP.chmod(target, 0o700).catch(constVoid);
      return target;
    },

    stateDigest,
    cookieDigest,

    dispose: () => {
      if (cachedRootKey) {
        cachedRootKey.fill(0);
        cachedRootKey = null;
      }
      pendingRootKey = null;
    },
  };
  return store;
};
