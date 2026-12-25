// @effect-diagnostics-next-line nodeBuiltinImport:off -- public identifier for an independently random 256-bit pairing key.
import * as NodeCrypto from "node:crypto";
import { ApiKeyError } from "@t3tools/contracts";
import {
  browserPeerAccount,
  browserPeerKey,
  browserPacketLimit,
  rewrapBrowserPacket,
} from "@t3tools/shared/browserPeer";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { CompactEncrypt, compactDecrypt } from "jose";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type { ApiKeyVault } from "./ApiKeyVault.ts";
import {
  WireKey,
  storageError,
  wrapId,
  type Peer,
  type Change,
  type Writer,
} from "./ApiKeyLedger.ts";

const packet = Schema.Struct({
  from: Schema.Literals(["Mac", "Remote"]),
  version: Schema.Literal(1),
  rows: Schema.Array(Schema.Struct({ item: WireKey, value: Schema.optional(Schema.String) })).check(
    Schema.isMaxLength(2048),
  ),
});
const decodePacket = Schema.decodeUnknownSync(Schema.fromJsonString(packet));
const encodePacket = Schema.encodeSync(Schema.fromJsonString(packet));
const aad = "sshcode-key-sync-v1";
const MAX_BYTES = 960 * 1024;
const text = new TextDecoder("utf-8", { fatal: true });
const bytes = new TextEncoder();
const validKey = /^[A-Za-z0-9_-]{43}$/;
const tryWrappingKey = (key: Redacted.Redacted<string>) => {
  const raw = Redacted.value(key);
  if (!validKey.test(raw)) return undefined;
  const decoded = Buffer.from(raw, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === raw ? decoded : undefined;
};
const wrappingKey = (key: Redacted.Redacted<string>) => {
  const decoded = tryWrappingKey(key);
  if (!decoded) throw new Error();
  return decoded;
};

const keyId = (key: Redacted.Redacted<string>) =>
  NodeCrypto.createHash("sha256").update(aad).update(wrappingKey(key)).digest("hex").slice(0, 24);
const stampKid = (stamp: string) => {
  const trimmed = stamp.startsWith("previous:") ? stamp.slice("previous:".length) : stamp;
  const separator = trimmed.indexOf(":");
  return separator === -1 ? "" : trimmed.slice(0, separator);
};
// Unattended mailboxes must not expose credential values. Only the two
// credential stores keep the wrapping key after the initial SSH handoff.
export const seal = (key: Redacted.Redacted<string>, from: Writer, rows: readonly Change[]) =>
  Effect.tryPromise({
    try: async () => {
      const plaintext = encodePacket({
        from,
        version: 1,
        rows: rows.flatMap(({ item, value, lost }) =>
          lost ? [] : [{ item, ...(value === undefined ? {} : { value: Redacted.value(value) }) }],
        ),
      });
      const token = await new CompactEncrypt(bytes.encode(plaintext))
        .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: aad, kid: keyId(key) })
        .encrypt(wrappingKey(key));
      if (token.length > MAX_BYTES) throw new Error();
      return token;
    },
    catch: storageError,
  });
export const open = (key: Redacted.Redacted<string>, expected: Writer, token: string) =>
  Effect.tryPromise({
    try: async () => {
      if (!token.length || token.length > MAX_BYTES) throw new Error();
      const { protectedHeader, plaintext } = await compactDecrypt(token, wrappingKey(key), {
        keyManagementAlgorithms: ["dir"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      if (protectedHeader.typ !== aad || protectedHeader.kid !== keyId(key)) throw new Error();
      const data = decodePacket(text.decode(plaintext));
      if (data.from !== expected) throw new Error();
      return data.rows.map(({ item, value }): Change => ({
        item,
        ...(value === undefined ? {} : { value: Redacted.make(value) }),
      }));
    },
    catch: storageError,
  });

export function revisionOf(items: readonly WireKey[]) {
  // Generated only from public counters, not values or hashes of values.
  return items
    .map(({ name, revision: r }) => [name, r.Mac, r.Remote, r.deleted, r.at, r.by].join(":"))
    .join("|");
}

export interface Mirror {
  readonly mac: (stamp: string) => Effect.Effect<
    {
      readonly box: string;
      readonly revision: string;
      readonly previous?: Redacted.Redacted<readonly Change[]>;
      readonly enrollment?: Redacted.Redacted<string>;
    },
    ApiKeyError
  >;
  readonly accept: (token: string) => Effect.Effect<boolean, ApiKeyError>;
  readonly remote: Effect.Effect<void, ApiKeyError>;
}

export function makeMirror(
  peer: Peer,
  vault: ApiKeyVault["Service"],
  secrets: ServerSecretStore["Service"],
  crypto: Crypto.Crypto,
  retirePrevious: (incoming: readonly Change[]) => Effect.Effect<void, ApiKeyError>,
): Mirror {
  const read = (name: string, limit = MAX_BYTES) =>
    secrets.get(name, { privateMaxBytes: limit }).pipe(
      Effect.mapError(storageError),
      Effect.flatMap((opt) =>
        Effect.try({
          try: () => (Option.isSome(opt) ? text.decode(opt.value) : undefined),
          catch: storageError,
        }),
      ),
    );
  let registered: Redacted.Redacted<string> | undefined;
  const forBrowser = (key: Redacted.Redacted<string> | undefined) =>
    Effect.gen(function* () {
      if (!key || key === registered) return;
      const rawKey = tryWrappingKey(key);
      if (!rawKey) return;
      const subkey = browserPeerKey(rawKey);
      const prior = yield* vault.get(browserPeerAccount);
      if (!prior || Redacted.value(prior) !== subkey) {
        const pending = yield* read("preview-out", browserPacketLimit);
        if (pending && prior) {
          const packet = yield* Effect.tryPromise({
            try: () => rewrapBrowserPacket(pending, peer.machine, Redacted.value(prior), subkey),
            catch: storageError,
          }).pipe(Effect.option);
          if (Option.isSome(packet))
            yield* secrets.set("preview-out", bytes.encode(packet.value), { durable: true });
          // A stale writer may have used a still older key. Only discard a
          // packet unreadable with both keys, never one that failed to save.
          else yield* secrets.remove("preview-out");
        } else if (pending) {
          // The OS vault was erased. Tokens sealed to a lost key can no
          // longer be authenticated by this machine.
          yield* secrets.remove("preview-out");
        }
        yield* vault.set(browserPeerAccount, Redacted.make(subkey));
      }
      registered = key;
    }).pipe(Effect.ignore);
  let cached: Redacted.Redacted<string> | undefined;
  let sent: string | undefined;
  let lastBox: string | undefined;
  let received: string | undefined;
  // Only the existing authenticated SSH writer can make an offer. A stale
  // offer cannot replace the vault key unless the paired batch authenticates.
  const secret = Effect.gen(function* () {
    if (cached) return cached;
    const stored = yield* vault.get(wrapId);
    if (stored) {
      cached = stored;
      return stored;
    }
    if (peer.machine === "Remote") return;
    const key = Redacted.make(
      Buffer.from(yield* crypto.randomBytes(32).pipe(Effect.mapError(storageError))).toString(
        "base64url",
      ),
    );
    yield* vault.set(wrapId, key);
    cached = key;
    return key;
  }).pipe(Effect.tap(forBrowser));
  const accept = (token: string) =>
    Effect.gen(function* () {
      const key = yield* secret;
      if (key === undefined) return yield* storageError();
      const source = peer.machine === "Remote" ? "Mac" : "Remote";
      const incoming = yield* open(key, source, token);
      yield* peer.receive(incoming);
      if (peer.machine === "Remote") yield* retirePrevious(incoming);
      yield* peer.confirm(
        source,
        incoming.map((change) => change.item),
      );
      const index = yield* peer.index;
      return index.every(
        (item) =>
          !(item.macManaged || item.name === "GEMINI_API_KEY_AUTO") ||
          incoming.some(
            (row) =>
              row.item.name === item.name &&
              row.item.id === item.id &&
              revisionOf([row.item]) === revisionOf([item]),
          ),
      );
    });
  return {
    mac: (stamp) =>
      Effect.gen(function* () {
        if (peer.machine !== "Mac") return yield* storageError();
        const key = yield* secret;
        if (key === undefined) return yield* storageError();
        const rows = yield* peer.snapshot;
        const box = yield* seal(key, "Mac", rows);
        const kid = yield* Effect.try({ try: () => keyId(key), catch: storageError });
        return {
          box,
          revision: revisionOf(rows.map((row) => row.item)),
          ...(stampKid(stamp) !== kid ? { enrollment: key } : {}),
          ...(stamp.startsWith("previous:")
            ? {
                previous: Redacted.make(
                  rows.filter(
                    ({ item, lost }) =>
                      !lost && (item.macManaged || item.name === "GEMINI_API_KEY_AUTO"),
                  ),
                ),
              }
            : {}),
        };
      }),
    accept,
    remote: Effect.gen(function* () {
      if (peer.machine !== "Remote") return yield* storageError();
      const incoming = yield* read("api-key-in");
      const offer = yield* read("api-key-enroll", 16_384);
      if (offer && incoming) {
        const candidate = yield* vault.openEnrollment(offer);
        yield* open(candidate, "Mac", incoming);
        yield* vault.set(wrapId, candidate);
        cached = candidate;
        sent = received = lastBox = undefined;
        yield* secrets.remove("api-key-enroll").pipe(Effect.mapError(storageError));
      }
      const key = yield* secret;
      // A reset with a leftover outbox must ask the Mac to enroll again.
      if (!key) {
        if (!offer && sent !== "reset") {
          yield* secrets.remove("api-key-out").pipe(Effect.mapError(storageError));
          sent = "reset";
          lastBox = undefined;
        }
        return;
      }
      if (incoming && received !== incoming) {
        yield* accept(incoming);
        received = incoming;
      }
      const revision = revisionOf(yield* peer.index);
      if (sent === revision && lastBox !== undefined && (yield* read("api-key-out")) === lastBox)
        return;
      const rows = yield* peer.snapshot;
      const box = yield* seal(key, "Remote", rows);
      yield* secrets
        .set("api-key-out", bytes.encode(box), { durable: true })
        .pipe(Effect.mapError(storageError));
      lastBox = box;
      sent = revisionOf(rows.map((row) => row.item));
    }),
  };
}
