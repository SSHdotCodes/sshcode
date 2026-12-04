// @effect-diagnostics-next-line nodeBuiltinImport:off -- Noise needs AES-GCM, X25519, HKDF and timingSafeEqual.
import * as NodeCrypto from "node:crypto";

import { concatBytes } from "@noble/hashes/utils";

import {
  checkKemCiphertext,
  checkKemPublicKey,
  KEM_PUBLIC_KEY_BYTES,
  nobleMlKem768,
  type NoiseKem,
} from "./kem.ts";
import {
  checkedAeadKeyImporter,
  checkX25519Secret,
  KEY_BYTES,
  TAG_BYTES,
  type NoisePrimitives,
} from "./primitives.ts";

const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const equal: NoisePrimitives["equal"] = (left, right) =>
  left.length === right.length && NodeCrypto.timingSafeEqual(left, right);

function privateKey(raw: Uint8Array): NodeCrypto.KeyObject {
  checkX25519Secret(equal, raw);
  const key = Buffer.concat([PKCS8_PREFIX, raw]);
  try {
    return NodeCrypto.createPrivateKey({ key, format: "der", type: "pkcs8" });
  } finally {
    key.fill(0);
  }
}

const randomBytes: NoisePrimitives["randomBytes"] = (size) =>
  NodeCrypto.randomFillSync(new Uint8Array(size));

/** `SubjectPublicKeyInfo` for id-alg-ml-kem-768 (RFC 9935) up to the raw encapsulation key. */
const ML_KEM_768_SPKI_PREFIX = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");

/** The runtime's ML-KEM-768 (OpenSSL 3.5+, or BoringSSL in Electron), or undefined without one. */
export function nodeMlKem768(): NoiseKem | undefined {
  if (typeof NodeCrypto.encapsulate !== "function") return undefined;
  const publicKeyOf = (raw: Uint8Array) => {
    checkKemPublicKey(raw);
    return NodeCrypto.createPublicKey({
      key: Buffer.concat([ML_KEM_768_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
  };
  const kem: NoiseKem = {
    generateKeyPair() {
      const pair = NodeCrypto.generateKeyPairSync("ml-kem-768");
      const spki = pair.publicKey.export({ format: "der", type: "spki" });
      if (spki.length !== ML_KEM_768_SPKI_PREFIX.length + KEM_PUBLIC_KEY_BYTES) {
        throw new Error("Unexpected ML-KEM-768 key encoding");
      }
      let privateKey: NodeCrypto.KeyObject | undefined = pair.privateKey;
      return {
        publicKey: Uint8Array.from(spki.subarray(ML_KEM_768_SPKI_PREFIX.length)),
        decapsulate(ciphertext) {
          if (!privateKey) throw new Error("ML-KEM key disposed");
          checkKemCiphertext(ciphertext);
          return ownedSecret(NodeCrypto.decapsulate(privateKey, ciphertext));
        },
        // A KeyObject's memory is the runtime's; dropping the last reference is all there is.
        dispose: () => void (privateKey = undefined),
      };
    },
    encapsulate(raw) {
      const { ciphertext, sharedKey } = NodeCrypto.encapsulate(publicKeyOf(raw));
      return {
        ciphertext: Uint8Array.from(ciphertext),
        sharedSecret: ownedSecret(sharedKey),
      };
    },
  };
  try {
    // A runtime can have the functions and not the algorithm: prove one round trip, once.
    const pair = kem.generateKeyPair();
    const sent = kem.encapsulate(pair.publicKey);
    const got = pair.decapsulate(sent.ciphertext);
    pair.dispose();
    try {
      return equal(got, sent.sharedSecret) ? kem : undefined;
    } finally {
      got.fill(0);
      sent.sharedSecret.fill(0);
    }
  } catch {
    return undefined;
  }
}

/** The caller's copy of a secret the runtime returned, with the runtime's buffer cleared. */
function ownedSecret(runtime: Uint8Array): Uint8Array {
  try {
    return Uint8Array.from(runtime);
  } finally {
    runtime.fill(0);
  }
}

export const nodeNoisePrimitives: NoisePrimitives = {
  randomBytes,
  kem: nodeMlKem768() ?? nobleMlKem768(randomBytes),
  equal,
  publicKey: (raw) =>
    Uint8Array.from(
      NodeCrypto.createPublicKey(privateKey(raw))
        .export({ format: "der", type: "spki" })
        .subarray(SPKI_PREFIX.length),
    ),
  dh(raw, peer) {
    if (peer.length !== KEY_BYTES) throw new Error("Invalid X25519 public key");
    const publicKey = NodeCrypto.createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, peer]),
      format: "der",
      type: "spki",
    });
    const shared = NodeCrypto.diffieHellman({ privateKey: privateKey(raw), publicKey });
    try {
      checkX25519Secret(equal, shared);
      return Uint8Array.from(shared);
    } finally {
      shared.fill(0);
    }
  },
  hash: (input) => Uint8Array.from(NodeCrypto.createHash("sha256").update(input).digest()),
  hkdf: (ikm, salt, info, length) =>
    new Uint8Array(NodeCrypto.hkdfSync("sha256", ikm, salt, info, length)),
  importAeadKey: checkedAeadKeyImporter((raw) => {
    const key = NodeCrypto.createSecretKey(raw);
    return {
      seal(nonce, aad, plaintext) {
        const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce, {
          authTagLength: TAG_BYTES,
        });
        cipher.setAAD(aad);
        const body = cipher.update(plaintext);
        try {
          const tail = cipher.final();
          const tag = cipher.getAuthTag();
          try {
            return concatBytes(body, tail, tag);
          } finally {
            tail.fill(0);
            tag.fill(0);
          }
        } finally {
          body.fill(0);
        }
      },
      open(nonce, aad, ciphertext) {
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonce, {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
        const plain = decipher.update(ciphertext.subarray(0, -TAG_BYTES));
        try {
          const tail = decipher.final();
          try {
            const output = new Uint8Array(plain.length + tail.length);
            output.set(plain);
            output.set(tail, plain.length);
            return output;
          } finally {
            tail.fill(0);
          }
        } finally {
          plain.fill(0);
        }
      },
    };
  }),
};
