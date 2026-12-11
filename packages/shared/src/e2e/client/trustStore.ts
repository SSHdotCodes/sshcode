import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

import type { MacPin } from "../keyStores.ts";
import {
  checkX25519Secret,
  KEY_BYTES,
  noblePrimitives,
  type X25519KeyPair,
} from "../primitives.ts";

export const DEVICE_KEY_ITEM = "t3code.e2e.device-key";
export const PIN_ITEM_PREFIX = "t3code.e2e.pin.";
export const PLAIN_CHOICE_ITEM_PREFIX = "t3code.e2e.plain.";
/** The server key first seen in session mode. Not a pin: no device was enrolled. */
export const SERVER_KEY_ITEM_PREFIX = "t3code.e2e.seen.";
/** The newest protocol version a server said it runs, in an authenticated handshake. */
export const SERVER_VERSION_ITEM_PREFIX = "t3code.e2e.version.";
/** Server keys a trusted server vouched for (`ServerConfig.introductions`), one item for all. */
export const INTRODUCTIONS_ITEM = "t3code.e2e.introductions";
/** At most this many computers per introducing server. */
const MAX_INTRODUCTIONS = 8;
/** An introduced computer's label is cut to this many characters when saved. */
const MAX_INTRODUCTION_LABEL = 64;

/** A computer a server this device trusts vouched for, with the key it named. */
export interface Introduction {
  readonly environmentId: string;
  readonly publicKey: Uint8Array;
  readonly label: string;
  /** The environment whose config carried it. */
  readonly introducedBy: string;
}

/** An introduction that took no effect: `introducedBy` named another key for `environmentId`. */
export interface IntroductionConflict {
  readonly environmentId: string;
  readonly label: string;
  readonly introducedBy: string;
  /**
   * True when this device remembers or pinned a key for the computer and it stays in use; the
   * introduction disagrees with that key. False when no key is held here and another server
   * introduced a different one (`disagreesWith`), so neither is used.
   */
  readonly keepsRememberedKey: boolean;
  /** The other server whose introduction names a different key, when no key is held here. */
  readonly disagreesWith?: string;
}

/** A key this device may add a computer with: one it remembers, or one it was introduced to. */
export interface AdditionKey {
  readonly publicKey: Uint8Array;
  readonly source: "remembered" | "introduced";
}

/** Explicit per-server plaintext choice in the public build (§13.3, A-E17.2). */
export interface PlaintextChoice {
  readonly v: 1;
  /** Canonical normalized `hostname:port` the choice is bound to. */
  readonly hostPort: string;
  readonly chosenAt: string;
}

export class ClientTrustError extends Error {
  readonly reason: "corrupt" | "unavailable" | "changed";

  constructor(reason: ClientTrustError["reason"]) {
    super(`Client E2E storage: ${reason}`);
    this.reason = reason;
  }
}

export interface ClientTrustStore {
  readonly readDeviceKey: () => Promise<X25519KeyPair | undefined>;
  readonly readPin: (environmentId: string) => Promise<MacPin | undefined>;
  /** The caller retains this key across attempts and clears it when enrollment ends. */
  readonly prepareEnrollment: (
    environmentId: string,
    makeKey: () => X25519KeyPair,
  ) => Promise<PreparedEnrollment>;
  /** An authenticated removal supplies the pin it authenticated against. A local forget omits it. */
  readonly removePin: (environmentId: string, expected?: MacPin) => Promise<void>;
  /** Returns the stored plaintext choice only when the environment has no pin (§13.3). */
  readonly readPlaintextChoice: (environmentId: string) => Promise<PlaintextChoice | undefined>;
  /** Stores an explicit user plaintext choice; refuses if a pin exists (§13.3). */
  readonly setPlaintextChoice: (environmentId: string, choice: PlaintextChoice) => Promise<void>;
  /** Removes any stored plaintext choice ("Stop connecting without encryption", §13.3). */
  readonly clearPlaintextChoice: (environmentId: string) => Promise<void>;
  /** The server key a session-mode connection to this environment first reached. */
  readonly readServerKey: (environmentId: string) => Promise<Uint8Array | undefined>;
  /**
   * Remembers the key of a session-mode `ready`. The first key stays: a different one is
   * refused with `changed`, so a later answer from another key can never replace it.
   */
  readonly rememberServerKey: (
    environmentId: string,
    publicKey: Uint8Array,
    seenAt: string,
  ) => Promise<void>;
  /** A local forget, when the user removes the environment from this device. */
  readonly forgetServerKey: (environmentId: string) => Promise<void>;
  /**
   * The newest protocol version this environment's server last said it runs. It only saves a
   * round trip: a client that starts too low is told so in message 2, and one that starts too
   * high falls back and is told the same. Nothing here is trusted for security.
   */
  readonly readServerVersion: (environmentId: string) => Promise<number | undefined>;
  readonly rememberServerVersion: (environmentId: string, version: number) => Promise<void>;
  readonly watchPin: (environmentId: string, onChange: () => void) => () => void;
  /**
   * The introductions in effect: for each environment, the key every server that introduced
   * it names, when that key also matches any key this device remembers or pinned for it.
   */
  readonly readIntroductions: () => Promise<ReadonlyArray<Introduction>>;
  /**
   * Replaces what `introducedBy` vouches for. Every introduction is kept, labels cut to 64
   * characters, but one that names a different key than this device remembers or pinned for
   * that environment, or, when it holds none, than another server introduced, is a conflict: it
   * takes no effect, and neither does the other server's for that environment. Removing the
   * remembered key (`forgetServerKey`) lets a kept introduction take effect again. Resolves
   * with the conflicts not reported before, so each is shown once.
   */
  readonly replaceIntroductions: (
    introducedBy: string,
    offered: ReadonlyArray<Omit<Introduction, "introducedBy">>,
  ) => Promise<ReadonlyArray<IntroductionConflict>>;
  /**
   * The key adding this environment would check its server against: the remembered or pinned
   * one, else an introduced one. Undefined when this device holds none.
   */
  readonly readAdditionKey: (environmentId: string) => Promise<AdditionKey | undefined>;
}

export interface PreparedEnrollment {
  readonly key: X25519KeyPair;
  readonly pin: MacPin | undefined;
  /** Call only after the first encrypted record validates as ready. */
  readonly commit: (pin: MacPin) => Promise<void>;
}

interface TrustTransaction {
  get(key: string): unknown;
  /** Take a snapshot of byte values before returning. */
  set(key: string, value: string | Uint8Array): void;
  delete(key: string): void;
}

export interface ClientTrustStorage {
  readonly keyFormat: "base64url" | "bytes";
  /** The operation is synchronous so IndexedDB can queue writes from its last read callback. */
  readonly transact: <A>(
    keys: ReadonlyArray<string>,
    mode: "readonly" | "readwrite",
    operation: (items: TrustTransaction) => A,
  ) => Promise<A>;
  readonly announcePinChange: (environmentId: string) => void;
  readonly watchPin: ClientTrustStore["watchPin"];
}

function keyBytes(value: string): Uint8Array {
  if (value.length !== 43 || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) {
    throw new ClientTrustError("corrupt");
  }
  return Result.getOrThrow(Base64Url.decode(value));
}

function readKey(raw: unknown, format: ClientTrustStorage["keyFormat"]): X25519KeyPair | undefined {
  if (raw === undefined) return undefined;
  let privateKey: Uint8Array | undefined;
  try {
    if (format === "bytes" && raw instanceof Uint8Array) privateKey = Uint8Array.from(raw);
    if (format === "base64url" && typeof raw === "string") privateKey = keyBytes(raw);
    if (!privateKey) throw new ClientTrustError("corrupt");
    return { privateKey, publicKey: noblePrimitives.publicKey(privateKey) };
  } catch {
    privateKey?.fill(0);
    throw new ClientTrustError("corrupt");
  }
}

function readPin(raw: unknown): MacPin | undefined {
  if (raw === undefined) return undefined;
  try {
    if (typeof raw !== "string") throw new ClientTrustError("corrupt");
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("v" in value) ||
      value.v !== 1 ||
      !("s" in value) ||
      typeof value.s !== "string" ||
      !("enrolledAt" in value) ||
      typeof value.enrolledAt !== "string" ||
      !("deviceId" in value) ||
      typeof value.deviceId !== "string" ||
      value.deviceId.length === 0 ||
      value.enrolledAt.length === 0
    ) {
      throw new ClientTrustError("corrupt");
    }
    const publicKey = keyBytes(value.s);
    checkX25519Secret(noblePrimitives.equal, publicKey);
    return { v: 1, publicKey, enrolledAt: value.enrolledAt, deviceId: value.deviceId };
  } catch {
    throw new ClientTrustError("corrupt");
  }
}

function pinValue(pin: MacPin): string {
  checkX25519Secret(noblePrimitives.equal, pin.publicKey);
  if (pin.v !== 1 || !pin.enrolledAt.length || !pin.deviceId.length)
    throw new ClientTrustError("corrupt");
  return JSON.stringify({
    v: pin.v,
    s: Base64Url.encode(pin.publicKey),
    enrolledAt: pin.enrolledAt,
    deviceId: pin.deviceId,
  });
}

function pinStamp(raw: unknown): string | undefined | false {
  // Other IndexedDB value types are corrupt and can never replace a valid pin.
  return typeof raw === "string" || raw === undefined ? raw : false;
}

function keyStamp(raw: unknown): string | undefined | false {
  if (raw === undefined) return undefined;
  if (!(raw instanceof Uint8Array) && typeof raw !== "string") return false;
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
  const digest = noblePrimitives.hash(bytes);
  try {
    return Base64Url.encode(digest);
  } finally {
    digest.fill(0);
    if (typeof raw === "string") bytes.fill(0);
  }
}

function pinItem(id: string): string {
  if (!id.length) throw new ClientTrustError("corrupt");
  return PIN_ITEM_PREFIX + id;
}

function plainItem(id: string): string {
  if (!id.length) throw new ClientTrustError("corrupt");
  return PLAIN_CHOICE_ITEM_PREFIX + id;
}

function serverKeyItem(id: string): string {
  if (!id.length) throw new ClientTrustError("corrupt");
  return SERVER_KEY_ITEM_PREFIX + id;
}

function serverVersionItem(id: string): string {
  if (!id.length) throw new ClientTrustError("corrupt");
  return SERVER_VERSION_ITEM_PREFIX + id;
}

/** An unreadable hint is no hint: the handshake finds the version out again. */
function readServerVersionValue(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || !("vmax" in value)) return undefined;
    const version = value.vmax;
    return typeof version === "number" && Number.isSafeInteger(version) && version >= 1
      ? version
      : undefined;
  } catch {
    return undefined;
  }
}

function readServerKeyValue(raw: unknown): Uint8Array | undefined {
  if (raw === undefined) return undefined;
  try {
    if (typeof raw !== "string") throw new ClientTrustError("corrupt");
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("v" in value) ||
      value.v !== 1 ||
      !("s" in value) ||
      typeof value.s !== "string"
    ) {
      throw new ClientTrustError("corrupt");
    }
    const publicKey = keyBytes(value.s);
    checkX25519Secret(noblePrimitives.equal, publicKey);
    return publicKey;
  } catch {
    throw new ClientTrustError("corrupt");
  }
}

interface StoredIntroductions {
  readonly entries: ReadonlyArray<Introduction>;
  /** Conflicts already reported: environment, key and introducer. */
  readonly conflicts: ReadonlyArray<{
    readonly e: string;
    readonly s: string;
    readonly by: string;
  }>;
}

/** Unreadable introductions are none: a trusted server sends them again on its next config. */
function readIntroductionsValue(raw: unknown): StoredIntroductions {
  const none = { entries: [], conflicts: [] };
  if (typeof raw !== "string") return none;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || !("v" in value) || value.v !== 1)
      return none;
    const list = (key: string): ReadonlyArray<Record<string, unknown>> => {
      const items = (value as Record<string, unknown>)[key];
      return Array.isArray(items)
        ? items.filter(
            (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
          )
        : [];
    };
    const text = (item: Record<string, unknown>, key: string) => {
      const field = item[key];
      return typeof field === "string" && field.length > 0 ? field : undefined;
    };
    const entries = list("entries").flatMap((item): Array<Introduction> => {
      const environmentId = text(item, "e");
      const key = text(item, "s");
      const label = text(item, "l");
      const introducedBy = text(item, "by");
      if (!environmentId || !key || !label || !introducedBy) return [];
      try {
        const publicKey = keyBytes(key);
        checkX25519Secret(noblePrimitives.equal, publicKey);
        return [{ environmentId, publicKey, label, introducedBy }];
      } catch {
        return [];
      }
    });
    const conflicts = list("conflicts").flatMap((item) => {
      const e = text(item, "e");
      const key = text(item, "s");
      const by = text(item, "by");
      return e && key && by ? [{ e, s: key, by }] : [];
    });
    return { entries, conflicts };
  } catch {
    return none;
  }
}

/**
 * The key the introductions of one environment agree on, or undefined when there are none or
 * two servers name different keys.
 */
function agreedIntroduction(
  entries: ReadonlyArray<Introduction>,
  environmentId: string,
): Introduction | undefined {
  const named = entries.filter((entry) => entry.environmentId === environmentId);
  const [first] = named;
  if (first === undefined) return undefined;
  return named.every((entry) => noblePrimitives.equal(entry.publicKey, first.publicKey))
    ? first
    : undefined;
}

function introductionsValue(stored: StoredIntroductions): string {
  return JSON.stringify({
    v: 1,
    entries: stored.entries.map((entry) => ({
      e: entry.environmentId,
      s: Base64Url.encode(entry.publicKey),
      l: entry.label,
      by: entry.introducedBy,
    })),
    conflicts: stored.conflicts,
  });
}

function readPlaintextChoiceValue(raw: unknown): PlaintextChoice | undefined {
  if (raw === undefined) return undefined;
  try {
    if (typeof raw !== "string") throw new ClientTrustError("corrupt");
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("v" in value) ||
      value.v !== 1 ||
      !("hostPort" in value) ||
      typeof value.hostPort !== "string" ||
      value.hostPort.length === 0 ||
      /\s/.test(value.hostPort) ||
      !("chosenAt" in value) ||
      typeof value.chosenAt !== "string" ||
      value.chosenAt.length === 0
    ) {
      throw new ClientTrustError("corrupt");
    }
    return { v: 1, hostPort: value.hostPort, chosenAt: value.chosenAt };
  } catch {
    throw new ClientTrustError("corrupt");
  }
}

function plainChoiceValue(choice: PlaintextChoice): string {
  if (
    choice.v !== 1 ||
    !choice.hostPort.length ||
    /\s/.test(choice.hostPort) ||
    !choice.chosenAt.length
  ) {
    throw new ClientTrustError("corrupt");
  }
  return JSON.stringify({
    v: choice.v,
    hostPort: choice.hostPort,
    chosenAt: choice.chosenAt,
  });
}

export function createClientTrustStore(storage: ClientTrustStorage): ClientTrustStore {
  async function transact<A>(
    keys: ReadonlyArray<string>,
    mode: "readonly" | "readwrite",
    operation: (items: TrustTransaction) => A,
  ): Promise<A> {
    try {
      return await storage.transact(keys, mode, operation);
    } catch (error) {
      if (error instanceof ClientTrustError) throw error;
      throw new ClientTrustError("unavailable");
    }
  }

  function encodeKey(privateKey: Uint8Array) {
    try {
      checkX25519Secret(noblePrimitives.equal, privateKey);
    } catch {
      throw new ClientTrustError("corrupt");
    }
    return storage.keyFormat === "bytes" ? privateKey : Base64Url.encode(privateKey);
  }

  return {
    async readDeviceKey() {
      let key: X25519KeyPair | undefined;
      try {
        return await transact(
          [DEVICE_KEY_ITEM],
          "readonly",
          (items) => (key = readKey(items.get(DEVICE_KEY_ITEM), storage.keyFormat)),
        );
      } catch (error) {
        key?.privateKey.fill(0);
        throw error;
      }
    },
    readPin(id) {
      const item = pinItem(id);
      return transact([item], "readonly", (items) => readPin(items.get(item)));
    },
    async prepareEnrollment(id, makeKey) {
      const item = pinItem(id);
      const plain = plainItem(id);
      const keys = [DEVICE_KEY_ITEM, item];
      const commitKeys = [DEVICE_KEY_ITEM, item, plain];
      let ownedKey: X25519KeyPair | undefined;
      try {
        return await transact(keys, "readwrite", (items) => {
          const rawKey = items.get(DEVICE_KEY_ITEM);
          const rawPin = items.get(item);
          let originalPin = pinStamp(rawPin);
          let storedPin: MacPin | undefined;
          try {
            storedPin = readPin(rawPin);
          } catch {
            // Explicit enrollment may repair a corrupt pin after ready.
          }
          let existing: X25519KeyPair | undefined;
          let repairing = false;
          try {
            existing = readKey(rawKey, storage.keyFormat);
          } catch (error) {
            if (!(error instanceof ClientTrustError) || error.reason !== "corrupt") throw error;
            repairing = true;
          }
          const key = (ownedKey = existing ?? makeKey());
          const encoded = encodeKey(key.privateKey);
          if (!existing) {
            const publicKey = noblePrimitives.publicKey(key.privateKey);
            if (
              !noblePrimitives.equal(publicKey, key.publicKey) ||
              publicKey.length !== KEY_BYTES
            ) {
              throw new ClientTrustError("corrupt");
            }
            if (!repairing) items.set(DEVICE_KEY_ITEM, encoded);
          }
          const desiredKey = keyStamp(encoded);
          const originalKey = repairing ? keyStamp(rawKey) : desiredKey;
          return {
            key,
            get pin() {
              return storedPin;
            },
            async commit(pin) {
              const nextPin = pinValue(pin);
              // The socket can release the enrollment key before this transaction gets its lock.
              const repairKey = repairing ? Uint8Array.from(key.privateKey) : undefined;
              try {
                const repairValue = repairKey ? encodeKey(repairKey) : undefined;
                if (repairValue !== undefined && keyStamp(repairValue) !== desiredKey) {
                  throw new ClientTrustError("changed");
                }
                await transact(commitKeys, "readwrite", (current) => {
                  const currentKey = keyStamp(current.get(DEVICE_KEY_ITEM));
                  if (
                    (currentKey !== originalKey && currentKey !== desiredKey) ||
                    pinStamp(current.get(item)) !== originalPin
                  ) {
                    throw new ClientTrustError("changed");
                  }
                  if (repairValue !== undefined && currentKey !== desiredKey) {
                    current.set(DEVICE_KEY_ITEM, repairValue);
                  }
                  current.set(item, nextPin);
                  // Enrolling a Mac atomically deletes any public-build plaintext choice (§13.3).
                  if (current.get(plain) !== undefined) current.delete(plain);
                });
              } finally {
                repairKey?.fill(0);
              }
              originalPin = nextPin;
              storedPin = readPin(nextPin);
              storage.announcePinChange(id);
            },
          };
        });
      } catch (error) {
        ownedKey?.privateKey.fill(0);
        throw error;
      }
    },
    async removePin(id, expected) {
      const item = pinItem(id);
      const removed = await transact([item], "readwrite", (items) => {
        const current = items.get(item);
        if (current === undefined) return false;
        if (expected && pinValue(readPin(current)!) !== pinValue(expected)) return false;
        items.delete(item);
        return true;
      });
      if (removed) storage.announcePinChange(id);
    },
    readPlaintextChoice(id) {
      const pin = pinItem(id);
      const plain = plainItem(id);
      return transact([pin, plain], "readonly", (items) => {
        const storedPin = readPin(items.get(pin));
        if (storedPin !== undefined) return undefined;
        return readPlaintextChoiceValue(items.get(plain));
      });
    },
    async setPlaintextChoice(id, choice) {
      const pin = pinItem(id);
      const plain = plainItem(id);
      const encoded = plainChoiceValue(choice);
      await transact([pin, plain], "readwrite", (items) => {
        // Never allow storing a plaintext choice while any pin entry exists (§13.3).
        if (items.get(pin) !== undefined) throw new ClientTrustError("changed");
        items.set(plain, encoded);
      });
      storage.announcePinChange(id);
    },
    async clearPlaintextChoice(id) {
      const plain = plainItem(id);
      const removed = await transact([plain], "readwrite", (items) => {
        if (items.get(plain) === undefined) return false;
        items.delete(plain);
        return true;
      });
      if (removed) storage.announcePinChange(id);
    },
    readServerKey(id) {
      const item = serverKeyItem(id);
      return transact([item], "readonly", (items) => readServerKeyValue(items.get(item)));
    },
    async rememberServerKey(id, publicKey, seenAt) {
      const item = serverKeyItem(id);
      try {
        checkX25519Secret(noblePrimitives.equal, publicKey);
      } catch {
        throw new ClientTrustError("corrupt");
      }
      if (publicKey.length !== KEY_BYTES || !seenAt.length) throw new ClientTrustError("corrupt");
      const value = JSON.stringify({ v: 1, s: Base64Url.encode(publicKey), seenAt });
      await transact([item], "readwrite", (items) => {
        const current = readServerKeyValue(items.get(item));
        if (current === undefined) items.set(item, value);
        else if (!noblePrimitives.equal(current, publicKey)) throw new ClientTrustError("changed");
      });
    },
    async forgetServerKey(id) {
      const item = serverKeyItem(id);
      const version = serverVersionItem(id);
      await transact([item, version], "readwrite", (items) => {
        if (items.get(item) !== undefined) items.delete(item);
        if (items.get(version) !== undefined) items.delete(version);
      });
    },
    readServerVersion(id) {
      const item = serverVersionItem(id);
      return transact([item], "readonly", (items) => readServerVersionValue(items.get(item)));
    },
    async rememberServerVersion(id, version) {
      if (!Number.isSafeInteger(version) || version < 1) throw new ClientTrustError("corrupt");
      const item = serverVersionItem(id);
      const value = JSON.stringify({ v: 1, vmax: version });
      await transact([item], "readwrite", (items) => {
        if (items.get(item) !== value) items.set(item, value);
      });
    },
    watchPin: storage.watchPin,
    async readIntroductions() {
      const stored = await transact(
        [INTRODUCTIONS_ITEM],
        "readonly",
        (items) => readIntroductionsValue(items.get(INTRODUCTIONS_ITEM)).entries,
      );
      const ids = [...new Set(stored.map((entry) => entry.environmentId))];
      if (ids.length === 0) return [];
      const keys = [INTRODUCTIONS_ITEM, ...ids.flatMap((id) => [serverKeyItem(id), pinItem(id)])];
      return transact(keys, "readonly", (items) => {
        const entries = readIntroductionsValue(items.get(INTRODUCTIONS_ITEM)).entries;
        return ids.flatMap((id) => {
          const agreed = agreedIntroduction(entries, id);
          if (agreed === undefined) return [];
          let held: Uint8Array | undefined;
          try {
            held =
              readServerKeyValue(items.get(serverKeyItem(id))) ??
              readPin(items.get(pinItem(id)))?.publicKey;
          } catch {
            return [];
          }
          return held === undefined || noblePrimitives.equal(held, agreed.publicKey)
            ? [agreed]
            : [];
        });
      });
    },
    async replaceIntroductions(introducedBy, offered) {
      if (!introducedBy.length) throw new ClientTrustError("corrupt");
      const usable = new Map<string, Omit<Introduction, "introducedBy">>();
      for (const entry of offered) {
        // A server vouching for itself adds nothing; one entry per computer.
        if (
          entry.environmentId === introducedBy ||
          !entry.environmentId.length ||
          !entry.label.length ||
          usable.has(entry.environmentId) ||
          usable.size >= MAX_INTRODUCTIONS
        )
          continue;
        try {
          checkX25519Secret(noblePrimitives.equal, entry.publicKey);
        } catch {
          continue;
        }
        if (entry.publicKey.length !== KEY_BYTES) continue;
        usable.set(entry.environmentId, {
          ...entry,
          label: [...entry.label].slice(0, MAX_INTRODUCTION_LABEL).join(""),
        });
      }
      const ids = [...usable.keys()];
      const keys = [INTRODUCTIONS_ITEM, ...ids.flatMap((id) => [serverKeyItem(id), pinItem(id)])];
      return transact(keys, "readwrite", (items) => {
        const raw = items.get(INTRODUCTIONS_ITEM);
        const stored = readIntroductionsValue(raw);
        const entries = stored.entries.filter((entry) => entry.introducedBy !== introducedBy);
        const reported = stored.conflicts.filter((conflict) => conflict.by !== introducedBy);
        const others = [...entries];
        const fresh: Array<IntroductionConflict> = [];
        for (const entry of usable.values()) {
          // Kept even when it conflicts: removing the key it disagrees with lets it take effect.
          entries.push({ ...entry, introducedBy });
          const encoded = Base64Url.encode(entry.publicKey);
          let remembered: Uint8Array | undefined;
          try {
            remembered =
              readServerKeyValue(items.get(serverKeyItem(entry.environmentId))) ??
              readPin(items.get(pinItem(entry.environmentId)))?.publicKey;
          } catch {
            // An unreadable remembered key is not one this introduction may stand in for.
            remembered = new Uint8Array(KEY_BYTES);
          }
          // A key this device holds decides alone: an introduction naming it conflicts with
          // nothing, even when another server disagrees (that one was told when it reported).
          const disagreesWith =
            remembered === undefined
              ? others.find(
                  (other) =>
                    other.environmentId === entry.environmentId &&
                    !noblePrimitives.equal(other.publicKey, entry.publicKey),
                )?.introducedBy
              : undefined;
          if (
            remembered === undefined
              ? disagreesWith === undefined
              : noblePrimitives.equal(remembered, entry.publicKey)
          )
            continue;
          const conflict = { e: entry.environmentId, s: encoded, by: introducedBy };
          const known = stored.conflicts.some(
            (each) => each.e === conflict.e && each.s === conflict.s && each.by === conflict.by,
          );
          reported.push(conflict);
          if (!known)
            fresh.push({
              environmentId: entry.environmentId,
              label: entry.label,
              introducedBy,
              keepsRememberedKey: remembered !== undefined,
              ...(disagreesWith === undefined ? {} : { disagreesWith }),
            });
        }
        const next = introductionsValue({ entries, conflicts: reported });
        if (entries.length === 0 && reported.length === 0) {
          if (raw !== undefined) items.delete(INTRODUCTIONS_ITEM);
        } else if (raw !== next) items.set(INTRODUCTIONS_ITEM, next);
        return fresh;
      });
    },
    readAdditionKey(id) {
      const seen = serverKeyItem(id);
      const pin = pinItem(id);
      return transact([seen, pin, INTRODUCTIONS_ITEM], "readonly", (items) => {
        const remembered =
          readServerKeyValue(items.get(seen)) ?? readPin(items.get(pin))?.publicKey;
        if (remembered !== undefined) return { publicKey: remembered, source: "remembered" };
        // Two servers naming different keys vouch for neither.
        const first = agreedIntroduction(
          readIntroductionsValue(items.get(INTRODUCTIONS_ITEM)).entries,
          id,
        );
        if (first === undefined) return undefined;
        return { publicKey: first.publicKey, source: "introduced" };
      });
    },
  };
}
