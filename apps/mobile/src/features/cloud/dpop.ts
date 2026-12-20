import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import {
  DPOP_HANDSHAKE_CLAIM,
  DPOP_PLAINTEXT_CLAIM,
  DpopPublicJwk,
  normalizeDpopHtu,
} from "@t3tools/shared/dpopCommon";
import { deviceOnlySecureStoreOptions } from "../../persistence/mobile-secure-storage";

export class CloudDpopError extends Data.TaggedError("CloudDpopError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function cloudDpopError(message: string) {
  return (cause: unknown) => new CloudDpopError({ message, cause });
}

const DpopPrivateJwkSchema = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String,
});

const DPOP_KEYCHAIN_ACCESSIBILITY_MARKER = "when-unlocked-this-device-only" as const;

const DpopStoredKeySchema = Schema.Struct({
  ...DpopPublicJwk.fields,
  d: Schema.String,
  verified: Schema.optional(Schema.Boolean),
  thumbprint: Schema.optional(Schema.String),
  deviceOnly: Schema.optional(Schema.Boolean),
  accessibility: Schema.optional(Schema.Literal(DPOP_KEYCHAIN_ACCESSIBILITY_MARKER)),
});

const DpopStoredKeyJson = Schema.fromJsonString(DpopStoredKeySchema);
const decodeDpopStoredKeyJson = Schema.decodeUnknownEffect(DpopStoredKeyJson);
const encodeDpopStoredKeyJson = Schema.encodeEffect(DpopStoredKeyJson);

const DpopJwtHeaderJson = Schema.fromJsonString(
  Schema.Struct({
    typ: Schema.Literal("dpop+jwt"),
    alg: Schema.Literal("ES256"),
    jwk: DpopPublicJwk,
  }),
);

const DpopJwtPayloadJson = Schema.fromJsonString(
  Schema.Struct({
    htm: Schema.String,
    htu: Schema.String,
    jti: Schema.String,
    iat: Schema.Int,
    ath: Schema.optionalKey(Schema.String),
    [DPOP_HANDSHAKE_CLAIM]: Schema.optionalKey(Schema.String),
    [DPOP_PLAINTEXT_CLAIM]: Schema.optionalKey(Schema.Boolean),
  }),
);

const encodeDpopJwtHeaderJson = Schema.encodeEffect(DpopJwtHeaderJson);
const encodeDpopJwtPayloadJson = Schema.encodeEffect(DpopJwtPayloadJson);

function toExpoDigestAlgorithm(
  algorithm: Crypto.DigestAlgorithm,
): ExpoCrypto.CryptoDigestAlgorithm {
  switch (algorithm) {
    case "SHA-1":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA1;
    case "SHA-256":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA256;
    case "SHA-384":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA384;
    case "SHA-512":
      return ExpoCrypto.CryptoDigestAlgorithm.SHA512;
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Synchronous FIPS 180-4 SHA-256 so DPoP ath/thumbprint hashing never yields
 * across the Expo async bridge behind UI mount on cold launch.
 */
export function sha256Sync(data: Uint8Array): Uint8Array {
  const length = data.byteLength;
  const paddedLength = (((length + 9 + 63) >> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[length] = 0x80;
  const bitLength = length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0Source = w[i - 15]!;
      const s1Source = w[i - 2]!;
      const s0 =
        ((s0Source >>> 7) | (s0Source << 25)) ^
        ((s0Source >>> 18) | (s0Source << 14)) ^
        (s0Source >>> 3);
      const s1 =
        ((s1Source >>> 17) | (s1Source << 15)) ^
        ((s1Source >>> 19) | (s1Source << 13)) ^
        (s1Source >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export const layer = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: ExpoCrypto.getRandomBytes,
    digest: (algorithm, data) =>
      algorithm === "SHA-256"
        ? Effect.sync(() => sha256Sync(data))
        : Effect.promise(async () => {
            const input = new Uint8Array(data.length);
            input.set(data);
            return new Uint8Array(await ExpoCrypto.digest(toExpoDigestAlgorithm(algorithm), input));
          }),
  }),
);

interface NativeDpopKeys {
  generateDpopKey?: () => Promise<Uint8Array>;
  dpopKeyMatches?: (privateKey: Uint8Array, publicKey: Uint8Array) => Promise<boolean>;
  signDpop?: (privateKey: Uint8Array, signingInput: Uint8Array) => Promise<Uint8Array>;
  dpopKeyMatchesSync?: (privateKey: Uint8Array, publicKey: Uint8Array) => boolean;
  signDpopSync?: (privateKey: Uint8Array, signingInput: Uint8Array) => Uint8Array;
}

// Lazily resolved so Node/Vitest tests (which don't load native `expo`) fall back cleanly,
// while iOS uses CryptoKit P-256 and never loads pure-JS `@noble/curves` on Hermes.
let resolvedNativeDpopKeys: NativeDpopKeys | null | undefined;
function nativeDpopKeys(): NativeDpopKeys | null {
  if (resolvedNativeDpopKeys !== undefined) return resolvedNativeDpopKeys;
  const isVitest = typeof process !== "undefined" && Boolean(process.env?.VITEST);
  if (isVitest) {
    resolvedNativeDpopKeys = null;
    return null;
  }
  try {
    const expo = require("expo") as {
      readonly requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    const mod = expo.requireOptionalNativeModule?.<NativeDpopKeys>("T3NativeControls") ?? null;
    resolvedNativeDpopKeys =
      mod && (typeof mod.signDpopSync === "function" || typeof mod.signDpop === "function")
        ? mod
        : null;
  } catch {
    resolvedNativeDpopKeys = null;
  }
  return resolvedNativeDpopKeys;
}

let cachedNobleP256: typeof import("@noble/curves/nist").p256 | undefined;
function nobleP256() {
  if (cachedNobleP256 === undefined) {
    cachedNobleP256 = (require("@noble/curves/nist") as typeof import("@noble/curves/nist")).p256;
  }
  return cachedNobleP256;
}

type DpopPrivateJwk = typeof DpopPrivateJwkSchema.Type;

export interface DpopProofKeyPair {
  readonly privateJwk: DpopPrivateJwk;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

function readStoredDpopKey(): Effect.Effect<string | null, CloudDpopError> {
  const onError = cloudDpopError("Could not read the DPoP proof key.");
  const options = deviceOnlySecureStoreOptions();
  let getItemSync:
    | ((key: string, options?: SecureStore.SecureStoreOptions) => string | null)
    | null = null;
  try {
    const fn = SecureStore.getItem;
    if (typeof fn === "function") getItemSync = fn;
  } catch {
    getItemSync = null;
  }
  return getItemSync
    ? Effect.try({
        try: () =>
          options
            ? getItemSync(DPOP_PROOF_KEY_STORAGE_KEY, options)
            : getItemSync(DPOP_PROOF_KEY_STORAGE_KEY),
        catch: onError,
      })
    : Effect.tryPromise({
        try: () =>
          options
            ? SecureStore.getItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, options)
            : SecureStore.getItemAsync(DPOP_PROOF_KEY_STORAGE_KEY),
        catch: onError,
      });
}

function writeStoredDpopKey(value: string): Promise<void> {
  const options = deviceOnlySecureStoreOptions();
  return options
    ? SecureStore.setItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, value, options)
    : SecureStore.setItemAsync(DPOP_PROOF_KEY_STORAGE_KEY, value);
}

function base64UrlToBytes(value: string): Uint8Array {
  return Result.getOrThrow(Base64Url.decode(value));
}

function coordinateBytes(value: string): Uint8Array {
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== 32) {
    throw new Error("DPoP P-256 coordinate must be 32 bytes.");
  }
  return bytes;
}

function uncompressedPublicKeyFromJwk(jwk: DpopPublicJwk): Uint8Array {
  const x = coordinateBytes(jwk.x);
  const y = coordinateBytes(jwk.y);
  const out = new Uint8Array(65);
  out[0] = 0x04;
  out.set(x, 1);
  out.set(y, 33);
  return out;
}

function sha256Digest(
  data: Uint8Array,
  message: string,
): Effect.Effect<Uint8Array, CloudDpopError, Crypto.Crypto> {
  return Crypto.Crypto.pipe(
    Effect.flatMap((crypto) => crypto.digest("SHA-256", data)),
    Effect.mapError(cloudDpopError(message)),
  );
}

function base64UrlSha256(
  data: Uint8Array,
  message: string,
): Effect.Effect<string, CloudDpopError, Crypto.Crypto> {
  return sha256Digest(data, message).pipe(Effect.map(Base64Url.encode));
}

function dpopThumbprintInput(jwk: DpopPublicJwk): string {
  return JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
}

function computeDpopJwkThumbprintEffect(
  jwk: DpopPublicJwk,
): Effect.Effect<string, CloudDpopError, Crypto.Crypto> {
  return base64UrlSha256(
    new TextEncoder().encode(dpopThumbprintInput(jwk)),
    "Could not hash the DPoP public key thumbprint.",
  );
}

function computeDpopAccessTokenHashEffect(
  accessToken: string,
): Effect.Effect<string, CloudDpopError, Crypto.Crypto> {
  return base64UrlSha256(
    new TextEncoder().encode(accessToken),
    "Could not hash the DPoP access token.",
  );
}

function secureRandomBytes(
  byteCount: number,
  message: string,
): Effect.Effect<Uint8Array, CloudDpopError, Crypto.Crypto> {
  return Crypto.Crypto.pipe(
    Effect.flatMap((crypto) => crypto.randomBytes(byteCount)),
    Effect.mapError(cloudDpopError(message)),
  );
}

function publicJwkFromUncompressedPublicKey(publicKey: Uint8Array): DpopPublicJwk {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error("Generated DPoP public key is not an uncompressed P-256 point.");
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: Base64Url.encode(publicKey.slice(1, 33)),
    y: Base64Url.encode(publicKey.slice(33, 65)),
  };
}

function privateJwkFromPrivateKey(
  privateKey: Uint8Array,
  publicJwk: DpopPublicJwk,
): DpopPrivateJwk {
  return { ...publicJwk, d: Base64Url.encode(privateKey) };
}

export function generateDpopProofKeyPair(): Effect.Effect<
  DpopProofKeyPair,
  CloudDpopError,
  Crypto.Crypto
> {
  return Effect.gen(function* () {
    const native = nativeDpopKeys();
    if (native?.generateDpopKey) {
      const key = yield* Effect.tryPromise({
        try: () => native.generateDpopKey!(),
        catch: cloudDpopError("Could not generate the DPoP key pair."),
      });
      const publicJwk = yield* Effect.try({
        try: () => publicJwkFromUncompressedPublicKey(key.slice(32)),
        catch: cloudDpopError("Generated DPoP public key is invalid."),
      });
      const thumbprint = yield* computeDpopJwkThumbprintEffect(publicJwk);
      return {
        privateJwk: privateJwkFromPrivateKey(key.slice(0, 32), publicJwk),
        publicJwk,
        thumbprint,
      };
    }

    const p256 = nobleP256();
    let privateKey: Uint8Array;
    do {
      privateKey = yield* secureRandomBytes(
        p256.CURVE.nByteLength,
        "Could not generate DPoP key pair randomness.",
      );
    } while (!p256.utils.isValidPrivateKey(privateKey));
    const publicJwk = yield* Effect.try({
      try: () => publicJwkFromUncompressedPublicKey(p256.getPublicKey(privateKey, false)),
      catch: cloudDpopError("Generated DPoP public key is invalid."),
    });
    const thumbprint = yield* computeDpopJwkThumbprintEffect(publicJwk);
    return {
      privateJwk: privateJwkFromPrivateKey(privateKey, publicJwk),
      publicJwk,
      thumbprint,
    };
  });
}

function verifyStoredKeyMatches(
  privateKey: Uint8Array,
  publicJwk: DpopPublicJwk,
): Effect.Effect<void, CloudDpopError> {
  const onInvalid = cloudDpopError("Stored DPoP proof key is invalid.");
  const native = nativeDpopKeys();
  if (native?.dpopKeyMatchesSync) {
    return Effect.try({
      try: () => {
        const publicKey = uncompressedPublicKeyFromJwk(publicJwk);
        if (!native.dpopKeyMatchesSync!(privateKey, publicKey)) {
          throw new Error("Stored DPoP key does not match its public key.");
        }
      },
      catch: onInvalid,
    });
  }
  if (native?.dpopKeyMatches) {
    return Effect.try({
      try: () => uncompressedPublicKeyFromJwk(publicJwk),
      catch: onInvalid,
    }).pipe(
      Effect.flatMap((publicKey) =>
        Effect.tryPromise({
          try: () => native.dpopKeyMatches!(privateKey, publicKey),
          catch: onInvalid,
        }),
      ),
      Effect.flatMap((matches) =>
        matches
          ? Effect.void
          : Effect.fail(new CloudDpopError({ message: "Stored DPoP proof key is invalid." })),
      ),
    );
  }
  return Effect.try({
    try: () => {
      const derived = publicJwkFromUncompressedPublicKey(
        nobleP256().getPublicKey(privateKey, false),
      );
      if (derived.x !== publicJwk.x || derived.y !== publicJwk.y) {
        throw new Error("Stored DPoP key does not match its public key.");
      }
    },
    catch: onInvalid,
  });
}

export function loadOrCreateDpopProofKeyPair(): Effect.Effect<
  DpopProofKeyPair,
  CloudDpopError,
  Crypto.Crypto
> {
  return Effect.gen(function* () {
    const stored = yield* readStoredDpopKey();
    if (stored) {
      const decoded = yield* decodeDpopStoredKeyJson(stored).pipe(
        Effect.mapError(cloudDpopError("Stored DPoP proof key is invalid.")),
      );
      const {
        verified: storedVerified,
        thumbprint: storedThumbprint,
        deviceOnly: storedDeviceOnly,
        accessibility: storedAccessibility,
        ...storedPrivateJwk
      } = decoded;
      const { d: _d, ...publicJwk } = storedPrivateJwk;
      const privateKey = yield* Effect.try({
        try: () => {
          const scalar = coordinateBytes(storedPrivateJwk.d);
          uncompressedPublicKeyFromJwk(publicJwk);
          return scalar;
        },
        catch: cloudDpopError("Stored DPoP proof key is invalid."),
      });

      if (storedVerified !== true) {
        yield* verifyStoredKeyMatches(privateKey, publicJwk);
      }

      const thumbprint =
        typeof storedThumbprint === "string" && storedThumbprint.length > 0
          ? storedThumbprint
          : yield* computeDpopJwkThumbprintEffect(publicJwk);

      if (
        storedVerified !== true ||
        storedThumbprint !== thumbprint ||
        storedDeviceOnly !== true ||
        storedAccessibility !== DPOP_KEYCHAIN_ACCESSIBILITY_MARKER
      ) {
        // Persist verified flag, thumbprint, and unlocked-only device-bound Keychain
        // accessibility in place so older keys upgrade without rotating.
        const upgraded = JSON.stringify({
          ...storedPrivateJwk,
          verified: true,
          thumbprint,
          deviceOnly: true,
          accessibility: DPOP_KEYCHAIN_ACCESSIBILITY_MARKER,
        });
        void writeStoredDpopKey(upgraded).catch(() => undefined);
      }

      return {
        privateJwk: storedPrivateJwk,
        publicJwk,
        thumbprint,
      };
    }

    const generated = yield* generateDpopProofKeyPair();
    const encodedStoredKey = yield* encodeDpopStoredKeyJson({
      ...generated.privateJwk,
      verified: true,
      thumbprint: generated.thumbprint,
      deviceOnly: true,
      accessibility: DPOP_KEYCHAIN_ACCESSIBILITY_MARKER,
    }).pipe(Effect.mapError(cloudDpopError("Could not encode the DPoP proof key.")));
    yield* Effect.tryPromise({
      try: () => writeStoredDpopKey(encodedStoredKey),
      catch: cloudDpopError("Could not store the DPoP proof key."),
    });
    return generated;
  });
}

function normalizeHtu(url: string): Effect.Effect<string, CloudDpopError> {
  const normalized = normalizeDpopHtu(url);
  return normalized
    ? Effect.succeed(normalized)
    : Effect.fail(new CloudDpopError({ message: "DPoP URL is invalid." }));
}

export function createDpopProof(input: {
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string;
  /** The end-to-end handshake this proof is for (`DPOP_HANDSHAKE_CLAIM`). */
  readonly handshake?: string;
  /** The user chose to connect without encryption (`DPOP_PLAINTEXT_CLAIM`). */
  readonly plaintextChosen?: true;
  readonly proofKey?: DpopProofKeyPair;
}): Effect.Effect<
  { readonly proof: string; readonly thumbprint: string },
  CloudDpopError,
  Crypto.Crypto
> {
  return Effect.gen(function* () {
    const keyPair = input.proofKey ?? (yield* generateDpopProofKeyPair());
    const privateKey = yield* Effect.try({
      try: () => base64UrlToBytes(keyPair.privateJwk.d),
      catch: cloudDpopError("Could not import DPoP private key."),
    });
    const nowMs = yield* Clock.currentTimeMillis;
    const jti = yield* Crypto.Crypto.pipe(
      Effect.flatMap((crypto) => crypto.randomUUIDv4()),
      Effect.mapError(cloudDpopError("Could not generate DPoP proof identifier.")),
    );
    const htu = yield* normalizeHtu(input.url);
    const header = yield* encodeDpopJwtHeaderJson({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: keyPair.publicJwk,
    }).pipe(
      Effect.map(Base64Url.encode),
      Effect.mapError(cloudDpopError("Could not encode DPoP proof header.")),
    );
    const ath = input.accessToken
      ? yield* computeDpopAccessTokenHashEffect(input.accessToken)
      : null;
    const payload = yield* encodeDpopJwtPayloadJson({
      htm: input.method.toUpperCase(),
      htu,
      jti,
      iat: Math.floor(nowMs / 1_000),
      ...(ath ? { ath } : {}),
      ...(input.handshake ? { [DPOP_HANDSHAKE_CLAIM]: input.handshake } : {}),
      ...(input.plaintextChosen ? { [DPOP_PLAINTEXT_CLAIM]: true } : {}),
    }).pipe(
      Effect.map(Base64Url.encode),
      Effect.mapError(cloudDpopError("Could not encode DPoP proof payload.")),
    );
    const signingInputBytes = new TextEncoder().encode(`${header}.${payload}`);
    const native = nativeDpopKeys();
    let signature: Uint8Array;
    if (native?.signDpopSync) {
      signature = yield* Effect.try({
        try: () => native.signDpopSync!(privateKey, signingInputBytes),
        catch: cloudDpopError("Could not sign DPoP proof."),
      });
    } else if (native?.signDpop) {
      signature = yield* Effect.tryPromise({
        try: () => native.signDpop!(privateKey, signingInputBytes),
        catch: cloudDpopError("Could not sign DPoP proof."),
      });
    } else {
      const signatureInputHash = yield* sha256Digest(
        signingInputBytes,
        "Could not hash DPoP signing input.",
      );
      signature = yield* Effect.try({
        try: () =>
          nobleP256().sign(signatureInputHash, privateKey, { prehash: false }).toCompactRawBytes(),
        catch: cloudDpopError("Could not sign DPoP proof."),
      });
    }
    return {
      proof: `${header}.${payload}.${Base64Url.encode(signature)}`,
      thumbprint: keyPair.thumbprint,
    };
  });
}
