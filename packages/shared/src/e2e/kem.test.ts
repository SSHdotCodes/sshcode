// @effect-diagnostics-next-line nodeBuiltinImport:off -- The runtime's own ML-KEM is the reference the portable one is checked against.
import * as NodeCrypto from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  KEM_CIPHERTEXT_BYTES,
  KEM_PUBLIC_KEY_BYTES,
  KEM_SECRET_BYTES,
  nobleMlKem768,
  type NoiseKem,
} from "./kem.ts";
import { nodeMlKem768, nodeNoisePrimitives } from "./node.ts";
import { webCryptoNoisePrimitives } from "./webCrypto.ts";

const randomBytes = (size: number) => NodeCrypto.randomFillSync(new Uint8Array(size));
const portable = nobleMlKem768(randomBytes);
const builtIn = nodeMlKem768();

afterEach(() => vi.unstubAllGlobals());

describe("ML-KEM-768 providers", () => {
  it("this runtime has ML-KEM built in, and the server uses it", () => {
    // Bug covered: a wrong key encoding makes the self-check fail and the server quietly run
    // the JavaScript fallback for good.
    expect(builtIn).toBeDefined();
    const spki = NodeCrypto.generateKeyPairSync("ml-kem-768").publicKey.export({
      format: "der",
      type: "spki",
    });
    expect(spki.length - KEM_PUBLIC_KEY_BYTES).toBe(22);
    const pair = builtIn!.generateKeyPair();
    const sent = nodeNoisePrimitives.kem!.encapsulate(pair.publicKey);
    expect(pair.decapsulate(sent.ciphertext)).toEqual(sent.sharedSecret);
  });

  it("the portable and the built-in provider agree in both directions (FIPS 203)", () => {
    // Bug covered: a library that implements a Kyber draft, which shares no secret with ML-KEM.
    const pairs: ReadonlyArray<readonly [NoiseKem, NoiseKem]> = [
      [portable, builtIn!],
      [builtIn!, portable],
      [portable, portable],
    ];
    for (const [initiator, responder] of pairs) {
      for (let round = 0; round < 5; round++) {
        const pair = initiator.generateKeyPair();
        const sent = responder.encapsulate(pair.publicKey);
        expect(pair.publicKey).toHaveLength(KEM_PUBLIC_KEY_BYTES);
        expect(sent.ciphertext).toHaveLength(KEM_CIPHERTEXT_BYTES);
        expect(sent.sharedSecret).toHaveLength(KEM_SECRET_BYTES);
        expect(pair.decapsulate(sent.ciphertext)).toEqual(sent.sharedSecret);
        pair.dispose();
      }
    }
  });

  it("a ciphertext for another key gives an unrelated secret, and bad lengths are refused", () => {
    for (const kem of [portable, builtIn!]) {
      const pair = kem.generateKeyPair();
      const other = kem.generateKeyPair();
      const sent = kem.encapsulate(other.publicKey);
      const wrong = pair.decapsulate(sent.ciphertext);
      expect(wrong).toHaveLength(KEM_SECRET_BYTES);
      expect(wrong).not.toEqual(sent.sharedSecret);
      expect(() => kem.encapsulate(pair.publicKey.subarray(1))).toThrow();
      expect(() => kem.encapsulate(new Uint8Array(KEM_PUBLIC_KEY_BYTES + 1))).toThrow();
      expect(() => pair.decapsulate(sent.ciphertext.subarray(1))).toThrow();
      // An encapsulation key with a coefficient outside the field fails the modulus check:
      // 3329 itself, in the first coefficient and in the last, with every other one valid.
      for (const at of [0, 1149]) {
        const invalid = Uint8Array.from(pair.publicKey);
        invalid[at] = 0x01;
        invalid[at + 1] = (invalid[at + 1]! & 0xf0) | 0x0d;
        expect(() => kem.encapsulate(invalid)).toThrow();
      }
      for (const at of [1, 1150]) {
        const invalid = Uint8Array.from(pair.publicKey);
        invalid[at] = (invalid[at]! & 0x0f) | 0x10;
        invalid[at + 1] = 0xd0;
        expect(() => kem.encapsulate(invalid)).toThrow();
      }
    }
  });

  it("the portable provider takes every random byte from the platform's source", () => {
    // Hermes has no global crypto.getRandomValues; a library fallback to it would throw there.
    vi.stubGlobal("crypto", {
      getRandomValues: () => {
        throw new Error("no global randomness on this platform");
      },
    });
    let drawn = 0;
    const kem = nobleMlKem768((size) => {
      drawn += size;
      return randomBytes(size);
    });
    const pair = kem.generateKeyPair();
    const sent = kem.encapsulate(pair.publicKey);
    expect(pair.decapsulate(sent.ciphertext)).toEqual(sent.sharedSecret);
    expect(drawn).toBe(64 + 32);
  });

  it("browsers get the portable provider", () => {
    const web = webCryptoNoisePrimitives();
    const pair = web.kem!.generateKeyPair();
    const sent = builtIn!.encapsulate(pair.publicKey);
    expect(pair.decapsulate(sent.ciphertext)).toEqual(sent.sharedSecret);
  });
});
