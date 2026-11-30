// @effect-diagnostics-next-line nodeBuiltinImport:off -- Noise needs AES-GCM, X25519, HKDF and timingSafeEqual.
import * as NodeCrypto from "node:crypto";

import { concatBytes } from "@noble/hashes/utils";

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

export const nodeNoisePrimitives: NoisePrimitives = {
  randomBytes: (size) => NodeCrypto.randomFillSync(new Uint8Array(size)),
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
