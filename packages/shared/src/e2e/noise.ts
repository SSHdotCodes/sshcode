import { concatBytes, utf8ToBytes } from "@noble/hashes/utils";

import { aesGcmNonce, EMPTY, MAX_NOISE_MESSAGE_BYTES } from "./constants.ts";
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES, type KemKeyPair } from "./kem.ts";
import {
  checkX25519Secret,
  disposeAeadKey,
  importOwnedAeadKey,
  KEY_BYTES,
  TAG_BYTES,
  type AeadKey,
  type NoisePrimitives,
} from "./primitives.ts";
import type { RecordFrame } from "./records.ts";
import { createTransport, type NoiseTransport } from "./transport.ts";

export type NoisePattern = "XX" | "XXpsk3";
type Role = "initiator" | "responder";

/** Prepare once per local static identity, not per connection. */
export class NoiseIdentity {
  readonly #privateKey: Uint8Array;
  readonly #publicKey: Uint8Array;
  readonly #primitives: NoisePrimitives;
  #closed = false;

  constructor(primitives: NoisePrimitives, privateKey: Uint8Array) {
    this.#primitives = primitives;
    const raw = Uint8Array.from(privateKey);
    try {
      checkX25519Secret(primitives.equal, raw);
      this.#publicKey = primitives.publicKey(raw);
      this.#privateKey = raw;
    } catch (error) {
      raw.fill(0);
      throw error;
    }
  }

  publicKey(): Uint8Array {
    return Uint8Array.from(this.#publicKey);
  }

  dh(peer: Uint8Array): Uint8Array {
    if (this.#closed) throw new Error("Noise identity closed");
    return this.#primitives.dh(this.#privateKey, peer);
  }

  close(): void {
    this.#closed = true;
    this.#privateKey.fill(0);
  }
}

export type NoiseHandshakeOptions = {
  readonly role: Role;
  readonly identity: NoiseIdentity;
  readonly prologue: Uint8Array;
  readonly expectedRemoteStaticKey?: Uint8Array;
  /** Responder only. Runs after message 3 authenticates and before its payload is returned. */
  readonly authorizeRemoteStaticKey?: (key: Uint8Array) => boolean;
  /**
   * Hybrid forward secrecy, the Noise HFS extension with ML-KEM-768: the initiator sends a KEM
   * key beside its ephemeral (`e1`), the responder answers with a ciphertext (`ekem1`), and
   * the KEM secret enters the key chain like a DH result. Everything from the responder's
   * static key on is then safe while either X25519 or ML-KEM holds. Static keys still
   * authenticate with X25519 alone: a recording cannot be forged into later.
   */
  readonly hybrid?: boolean;
} & (
  | { readonly pattern: "XX"; readonly psk?: never }
  | { readonly pattern: "XXpsk3"; readonly psk: Uint8Array }
);

export interface NoiseHandshakeResult {
  readonly handshakeHash: Uint8Array;
  readonly remoteStaticKey: Uint8Array;
  readonly transport: NoiseTransport;
}

export type NoiseHandshakeFinish =
  | { readonly state: "ready"; readonly result: NoiseHandshakeResult }
  | {
      readonly state: "awaiting-responder";
      /** Authenticate a padded record. Product code must still validate that it is `ready`. */
      readonly confirm: (ciphertext: Uint8Array) => Promise<{
        readonly result: NoiseHandshakeResult;
        readonly firstRecord: RecordFrame;
      }>;
      readonly close: () => void;
    };

export interface NoiseHandshake {
  readonly writeMessage: (payload?: Uint8Array) => Promise<Uint8Array>;
  readonly readMessage: (message: Uint8Array) => Promise<Uint8Array>;
  /** Unavailable during unpinned initiator enrollment. Not proof of PSK possession. */
  readonly remoteStaticKey: () => Uint8Array | undefined;
  /**
   * The transcript hash so far. After message 2 it covers both ephemeral keys and the
   * responder's static key, so the two ends of one handshake agree on it and nobody who sits
   * between them with a key of their own can make two handshakes share it.
   */
  readonly handshakeHash: () => Uint8Array;
  /** Transfers ownership once. Unpinned XXpsk3 initiators must authenticate a record first. */
  readonly finish: () => Promise<NoiseHandshakeFinish>;
  readonly close: () => void;
}

export class NoiseStaticKeyMismatch extends Error {
  constructor() {
    super("Noise peer static key does not match the expected key");
  }
}

/** The newest protocol version: 1 is X25519 alone, 2 the hybrid handshake. */
export const E2E_PROTOCOL_VERSION = 2;

/**
 * `offer` selects protocol version 2: the highest version the initiator says it supports, as
 * message 1's header carries it. Both sides hash it in, so changing it on the way fails the
 * handshake instead of steering it.
 */
export function sshCodeNoisePrologue(
  pattern: NoisePattern,
  environmentId: string,
  offer?: number,
): Uint8Array {
  if (pattern !== "XX" && pattern !== "XXpsk3") throw new Error("Invalid Noise prologue pattern");
  const id = utf8ToBytes(environmentId);
  if (id.length === 0 || id.length > 0xffff) throw new Error("Invalid Noise environment ID length");
  const mode = pattern === "XX" ? 1 : 2;
  if (offer === undefined) {
    return concatBytes(
      utf8ToBytes("t3-e2e/1"),
      Uint8Array.of(0, mode, id.length >>> 8, id.length & 0xff),
      id,
    );
  }
  if (!Number.isInteger(offer) || offer < 2 || offer > 0xff) {
    throw new Error("Invalid Noise prologue offer");
  }
  return concatBytes(
    utf8ToBytes("t3-e2e/2"),
    Uint8Array.of(0, mode, offer, id.length >>> 8, id.length & 0xff),
    id,
  );
}

const PATTERN = [["e"], ["e", "ee", "s", "es"], ["s", "se"]] as const;
const HYBRID_PATTERN = [
  ["e", "e1"],
  ["e", "ee", "ekem1", "s", "es"],
  ["s", "se"],
] as const;

/**
 * Raw Noise rev. 34 messages, without SSHCode's WebSocket envelope.
 * Message 1 does not protect secrets (in XXpsk3 its key is derived from public inputs).
 */
export function createNoiseHandshake(
  primitives: NoisePrimitives,
  options: NoiseHandshakeOptions,
): NoiseHandshake {
  const { role, pattern, identity, authorizeRemoteStaticKey } = options;
  if (
    (pattern !== "XX" && pattern !== "XXpsk3") ||
    (role !== "initiator" && role !== "responder")
  ) {
    throw new Error("Invalid Noise pattern or role");
  }
  const hasPsk = pattern === "XXpsk3";
  const hybrid = options.hybrid === true;
  const kem = primitives.kem;
  if (hybrid && !kem) throw new Error("The hybrid Noise handshake needs ML-KEM");
  const steps = hybrid ? HYBRID_PATTERN : PATTERN;
  if (
    (role !== "responder" && authorizeRemoteStaticKey !== undefined) ||
    (options.expectedRemoteStaticKey !== undefined &&
      options.expectedRemoteStaticKey.length !== KEY_BYTES) ||
    (hasPsk ? options.psk?.length !== KEY_BYTES : options.psk !== undefined)
  ) {
    throw new Error("Invalid Noise handshake keys");
  }

  const name = utf8ToBytes(
    hybrid
      ? `Noise_${hasPsk ? "XXhfs+psk3" : "XXhfs"}_25519+MLKEM768_AESGCM_SHA256`
      : `Noise_${pattern}_25519_AESGCM_SHA256`,
  );
  let hash = name.length > KEY_BYTES ? primitives.hash(name) : new Uint8Array(KEY_BYTES);
  if (name.length <= KEY_BYTES) hash.set(name);
  let chainingKey = Uint8Array.from(hash);
  mixHash(options.prologue);
  const expectedRemote =
    options.expectedRemoteStaticKey && Uint8Array.from(options.expectedRemoteStaticKey);
  const awaitingConfirmation = hasPsk && role === "initiator" && expectedRemote === undefined;
  const psk = options.psk && Uint8Array.from(options.psk);
  let ephemeralPrivateKey: Uint8Array | undefined;
  let remoteEphemeral: Uint8Array | undefined;
  let remoteStatic: Uint8Array | undefined;
  let kemKeyPair: KemKeyPair | undefined;
  let remoteKemKey: Uint8Array | undefined;
  let cipherKey: AeadKey | undefined;
  let nonce = 0;
  let step = 0;
  let busy = false;
  let closed = false;

  function close() {
    closed = true;
    chainingKey.fill(0);
    ephemeralPrivateKey?.fill(0);
    kemKeyPair?.dispose();
    psk?.fill(0);
    if (!busy) releaseCipher();
  }

  function releaseCipher() {
    const key = cipherKey;
    cipherKey = undefined;
    disposeAeadKey(key);
  }

  function mixHash(bytes: Uint8Array) {
    const input = concatBytes(hash, bytes);
    try {
      hash = primitives.hash(input);
    } finally {
      input.fill(0);
    }
  }

  async function mixKey(input: Uint8Array, alsoHash = false) {
    const length = KEY_BYTES * (alsoHash ? 3 : 2);
    const output = primitives.hkdf(input, chainingKey, EMPTY, length);
    let importing: Promise<AeadKey>;
    try {
      if (output.length !== length) throw new Error("Invalid Noise HKDF output");
      chainingKey.fill(0);
      chainingKey = Uint8Array.from(output.subarray(0, KEY_BYTES));
      if (alsoHash) mixHash(output.subarray(KEY_BYTES, 2 * KEY_BYTES));
      importing = importOwnedAeadKey(primitives, Uint8Array.from(output.subarray(-KEY_BYTES)));
    } finally {
      output.fill(0);
    }
    const next = await importing;
    const previous = cipherKey;
    if (next === previous) throw new Error("Noise handshake requires distinct key handles");
    cipherKey = next;
    previous?.dispose?.();
    if (closed) throw new Error("Noise handshake closed");
    nonce = 0;
  }

  function mixDh(local: "e" | "s", remote: Uint8Array | undefined) {
    if (!remote || (local === "e" && !ephemeralPrivateKey)) throw new Error("Missing Noise DH key");
    const dh = local === "s" ? identity.dh(remote) : primitives.dh(ephemeralPrivateKey!, remote);
    try {
      checkX25519Secret(primitives.equal, dh);
      return mixKey(dh);
    } finally {
      dh.fill(0);
    }
  }

  async function cryptAndHash(writing: boolean, bytes: Uint8Array) {
    if (closed) throw new Error("Noise handshake closed");
    if (!cipherKey) {
      mixHash(bytes);
      return Uint8Array.from(bytes);
    }
    const iv = aesGcmNonce(nonce);
    const result = await (writing
      ? cipherKey.seal(iv, hash, bytes)
      : cipherKey.open(iv, hash, bytes));
    try {
      if (closed) throw new Error("Noise handshake closed");
      nonce++;
      mixHash(writing ? result : bytes);
      return result;
    } catch (error) {
      result.fill(0);
      throw error;
    }
  }

  async function message(writing: boolean, input: Uint8Array): Promise<Uint8Array> {
    const tokens = steps[step];
    if (closed || busy || !tokens || writing !== ((step % 2 === 0) === (role === "initiator"))) {
      close();
      throw new Error("Unexpected Noise handshake operation");
    }
    busy = true;
    let bytes: Uint8Array | undefined;
    let payload: Uint8Array | undefined;
    const fields: Uint8Array[] = [];
    let staticMismatch = false;
    try {
      // XX's first payload is cleartext; XXpsk3 keys it with the public ephemeral.
      // This tag is required even for an empty first payload.
      const overhead =
        step === 0
          ? KEY_BYTES +
            (hasPsk ? TAG_BYTES : 0) +
            (hybrid ? KEM_PUBLIC_KEY_BYTES + (hasPsk ? TAG_BYTES : 0) : 0)
          : step === 1
            ? 2 * (KEY_BYTES + TAG_BYTES) + (hybrid ? KEM_CIPHERTEXT_BYTES + TAG_BYTES : 0)
            : KEY_BYTES + 2 * TAG_BYTES;
      if (
        (writing ? input.length + overhead : input.length) > MAX_NOISE_MESSAGE_BYTES ||
        (!writing && input.length < overhead)
      )
        throw new Error("Invalid Noise message size");

      bytes = Uint8Array.from(input);
      let offset = 0;
      for (const token of tokens) {
        switch (token) {
          case "e": {
            let pub: Uint8Array;
            if (writing) {
              ephemeralPrivateKey = primitives.randomBytes(KEY_BYTES);
              checkX25519Secret(primitives.equal, ephemeralPrivateKey);
              pub = primitives.publicKey(ephemeralPrivateKey);
              fields.push(pub);
            } else {
              pub = bytes.slice(offset, offset + KEY_BYTES);
              offset += KEY_BYTES;
              remoteEphemeral = pub;
            }
            mixHash(pub);
            if (hasPsk) await mixKey(pub);
            break;
          }
          case "s":
            if (writing) {
              fields.push(await cryptAndHash(true, identity.publicKey()));
            } else {
              const end = offset + KEY_BYTES + TAG_BYTES;
              remoteStatic = await cryptAndHash(false, bytes.subarray(offset, end));
              offset = end;
            }
            break;
          case "e1":
            // Under XXpsk3 a key already exists here, so the KEM key travels encrypted.
            if (writing) {
              kemKeyPair = kem!.generateKeyPair();
              fields.push(await cryptAndHash(true, kemKeyPair.publicKey));
            } else {
              const end = offset + KEM_PUBLIC_KEY_BYTES + (cipherKey ? TAG_BYTES : 0);
              remoteKemKey = await cryptAndHash(false, bytes.subarray(offset, end));
              offset = end;
            }
            break;
          case "ekem1": {
            let secret: Uint8Array | undefined;
            try {
              if (writing) {
                if (!remoteKemKey) throw new Error("Missing Noise KEM key");
                const sent = kem!.encapsulate(remoteKemKey);
                secret = sent.sharedSecret;
                fields.push(await cryptAndHash(true, sent.ciphertext));
              } else {
                if (!kemKeyPair) throw new Error("Missing Noise KEM key");
                const end = offset + KEM_CIPHERTEXT_BYTES + TAG_BYTES;
                const ciphertext = await cryptAndHash(false, bytes.subarray(offset, end));
                offset = end;
                secret = kemKeyPair.decapsulate(ciphertext);
                kemKeyPair.dispose();
              }
              if (secret.length !== KEY_BYTES) throw new Error("Invalid Noise KEM secret");
              await mixKey(secret);
            } finally {
              secret?.fill(0);
            }
            break;
          }
          case "ee":
            await mixDh("e", remoteEphemeral);
            break;
          case "es":
            if (role === "initiator") await mixDh("e", remoteStatic);
            else await mixDh("s", remoteEphemeral);
            break;
          case "se":
            if (role === "initiator") await mixDh("s", remoteEphemeral);
            else await mixDh("e", remoteStatic);
            break;
        }
      }
      if (step === 2) {
        ephemeralPrivateKey?.fill(0);
        if (psk) {
          const mixing = mixKey(psk, true);
          psk.fill(0);
          await mixing;
        }
      }
      payload = await cryptAndHash(writing, bytes.subarray(offset));
      if (closed) throw new Error("Noise handshake closed");
      staticMismatch =
        !writing &&
        remoteStatic !== undefined &&
        ((expectedRemote !== undefined && !primitives.equal(expectedRemote, remoteStatic)) ||
          (step === 2 &&
            authorizeRemoteStaticKey !== undefined &&
            authorizeRemoteStaticKey(Uint8Array.from(remoteStatic)) !== true));
      if (closed || staticMismatch) throw new Error("Noise peer rejected");
      step++;
      if (writing) return concatBytes(...fields, payload);
      const output = payload;
      payload = undefined;
      return output;
    } catch {
      close();
      if (staticMismatch) throw new NoiseStaticKeyMismatch();
      throw new Error("Noise handshake operation failed");
    } finally {
      bytes?.fill(0);
      payload?.fill(0);
      for (const field of fields) field.fill(0);
      busy = false;
      if (closed || step === steps.length) releaseCipher();
    }
  }

  return {
    writeMessage: (payload = EMPTY) => message(true, payload),
    readMessage: (bytes) => message(false, bytes),
    remoteStaticKey: () =>
      !awaitingConfirmation && !closed && !busy && remoteStatic
        ? Uint8Array.from(remoteStatic)
        : undefined,
    handshakeHash() {
      if (closed || busy) throw new Error("Noise handshake hash is not available");
      return Uint8Array.from(hash);
    },
    async finish() {
      if (closed || busy || step !== steps.length || !remoteStatic) {
        close();
        throw new Error("Noise handshake not complete or result already taken");
      }
      busy = true;
      try {
        const keys = primitives.hkdf(EMPTY, chainingKey, EMPTY, KEY_BYTES * 2);
        let opening: Promise<NoiseTransport>;
        try {
          const first = keys.subarray(0, KEY_BYTES);
          const second = keys.subarray(KEY_BYTES);
          opening =
            role === "initiator"
              ? createTransport(primitives, first, second)
              : createTransport(primitives, second, first);
        } finally {
          chainingKey.fill(0);
          keys.fill(0);
        }
        const transport = await opening;
        if (closed) {
          transport.close();
          throw new Error("Noise handshake closed");
        }
        const result: NoiseHandshakeResult = {
          handshakeHash: Uint8Array.from(hash),
          remoteStaticKey: Uint8Array.from(remoteStatic),
          transport,
        };
        if (!awaitingConfirmation) return { state: "ready", result };
        let started = false;
        return {
          state: "awaiting-responder",
          async confirm(ciphertext) {
            if (started) throw new Error("Noise responder confirmation already attempted");
            started = true;
            const firstRecord = await transport.receiveRecord(ciphertext);
            return { result, firstRecord };
          },
          close: transport.close,
        };
      } finally {
        busy = false;
        close();
      }
    },
    close,
  };
}

export type { NoiseTransport } from "./transport.ts";
