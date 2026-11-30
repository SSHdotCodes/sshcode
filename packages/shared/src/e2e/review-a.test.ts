import { describe, expect, it } from "vite-plus/test";

import { EMPTY } from "./constants.ts";
import { deriveEnrollmentPsk } from "./enrollment.ts";
import { fakeNoisePrimitives, sealWithRawKey } from "./fixtures.ts";
import { nodeNoisePrimitives as node } from "./node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoisePattern,
} from "./noise.ts";
import { checkedAeadKeyImporter, generateKeyPair, type NoisePrimitives } from "./primitives.ts";
import { createTransport, REKEY_INTERVAL } from "./transport.ts";
import { WebCryptoUnavailable, webCryptoNoisePrimitives } from "./webCrypto.ts";

const web = webCryptoNoisePrimitives();

function delayedHandleProvider() {
  const { promise: entered, resolve: started } = Promise.withResolvers<void>();
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let observedKeySum = -1;
  let disposed = 0;
  const provider: NoisePrimitives = {
    ...node,
    importAeadKey(raw) {
      const owned = Uint8Array.from(raw);
      return {
        async seal(nonce, aad, input) {
          started();
          await gate;
          observedKeySum = owned.reduce((sum, byte) => sum + byte, 0);
          return sealWithRawKey(node, owned, nonce, aad, input);
        },
        open() {
          throw new Error("Unexpected open");
        },
        dispose() {
          disposed++;
          owned.fill(0);
        },
      };
    },
  };
  return { provider, entered, release, keySum: () => observedKeySum, disposed: () => disposed };
}

describe("security review A regressions", () => {
  it.each([
    ["Node", node],
    ["WebCrypto", web],
    ["fake", fakeNoisePrimitives(1)],
  ] as const)("rejects seal and open on a disposed %s key handle", async (_, provider) => {
    const key = await provider.importAeadKey(new Uint8Array(32).fill(1));
    const nonce = new Uint8Array(12);
    const sealed = await key.seal(nonce, EMPTY, EMPTY);
    key.dispose?.();
    await expect((async () => key.seal(nonce, EMPTY, EMPTY))()).rejects.toThrow(
      "AEAD key disposed",
    );
    await expect((async () => key.open(nonce, EMPTY, sealed))()).rejects.toThrow(
      "AEAD key disposed",
    );
  });

  it("releases the underlying handle only once even if its disposer throws", async () => {
    let count = 0;
    const importer = checkedAeadKeyImporter(() => ({
      seal: () => new Uint8Array(16),
      open: () => EMPTY,
      dispose() {
        count++;
        throw new Error("Disposer failed");
      },
    }));
    const key = await importer(new Uint8Array(32));
    expect(() => key.dispose?.()).toThrow("Disposer failed");
    expect(() => key.dispose?.()).not.toThrow();
    expect(count).toBe(1);
  });

  it("both providers reject 16-byte and 24-byte AES-GCM keys", async () => {
    for (const provider of [node, web]) {
      await expect(provider.importAeadKey(new Uint8Array(16).fill(1))).rejects.toThrow();
      await expect(provider.importAeadKey(new Uint8Array(24).fill(1))).rejects.toThrow();
    }
  });

  it("nodeNoisePrimitives and webCryptoNoisePrimitives reject non-12-byte nonces", async () => {
    const key = new Uint8Array(32).fill(1);
    const plaintext = Uint8Array.of(1, 2, 3);
    for (const provider of [node, web]) {
      const aead = await provider.importAeadKey(key);
      const sealed = await aead.seal(new Uint8Array(12), EMPTY, plaintext);
      for (const length of [8, 16, 32]) {
        await expect(
          (async () => aead.seal(new Uint8Array(length), EMPTY, plaintext))(),
        ).rejects.toThrow();
        await expect(
          (async () => aead.open(new Uint8Array(length), EMPTY, sealed))(),
        ).rejects.toThrow();
      }
      await expect(
        (async () => aead.open(new Uint8Array(12), EMPTY, new Uint8Array(15)))(),
      ).rejects.toThrow();
      expect(await aead.open(new Uint8Array(12), EMPTY, sealed)).toEqual(plaintext);
    }
  });

  it("createTransport copies caller key buffers so external zeroing cannot corrupt live transport keys", async () => {
    const sendKey = new Uint8Array(32).fill(0xaa);
    const receiveKey = new Uint8Array(32).fill(0xbb);
    const plaintext = Uint8Array.of(7, 8, 9);
    const nonce = new Uint8Array(12);
    const expected = await sealWithRawKey(node, sendKey, nonce, EMPTY, plaintext);
    const inbound = await sealWithRawKey(node, receiveKey, nonce, EMPTY, plaintext);
    const pending = createTransport(web, sendKey, receiveKey);
    sendKey.fill(0);
    receiveKey.fill(0);
    const transport = await pending;
    expect(await transport.send(plaintext)).toEqual(expected);
    expect(await transport.receive(inbound)).toEqual(plaintext);
  });

  it("createTransport rejects non-32-byte keys and invalid initial counters at construction", async () => {
    await expect(createTransport(web, new Uint8Array(16), new Uint8Array(32))).rejects.toThrow();
    await expect(createTransport(node, new Uint8Array(32), new Uint8Array(16))).rejects.toThrow();
    await expect(
      createTransport(node, new Uint8Array(32), new Uint8Array(32), {
        send: -REKEY_INTERVAL,
        receive: 0,
      }),
    ).rejects.toThrow();
    for (const receive of [NaN, 0.5, -1, 2 ** 32 + 1]) {
      await expect(
        createTransport(node, new Uint8Array(32), new Uint8Array(32), { send: 0, receive }),
      ).rejects.toThrow();
    }
  });

  it("transport.close() does not dispose the handle of an in-flight seal", async () => {
    const observed = delayedHandleProvider();
    const transport = await createTransport(
      observed.provider,
      new Uint8Array(32).fill(0x42),
      new Uint8Array(32).fill(0x24),
    );
    const pendingSend = transport.send(Uint8Array.of(1, 2, 3));
    await observed.entered;
    transport.close();
    expect(observed.disposed()).toBe(1);
    observed.release();
    await expect(pendingSend).rejects.toThrow();
    expect(observed.keySum()).toBe(32 * 0x42);
    expect(observed.disposed()).toBe(2);
  });

  it("handshake.close() does not dispose the handle of an in-flight seal", async () => {
    const observed = delayedHandleProvider();
    const staticKey = generateKeyPair(node);
    const handshake = createNoiseHandshake(observed.provider, {
      pattern: "XXpsk3",
      role: "initiator",
      prologue: EMPTY,
      identity: new NoiseIdentity(node, staticKey.privateKey),
      psk: new Uint8Array(32).fill(0x33),
    });
    const pendingWrite = handshake.writeMessage(Uint8Array.of(1, 2, 3));
    await observed.entered;
    handshake.close();
    expect(observed.disposed()).toBe(0);
    observed.release();
    await expect(pendingWrite).rejects.toThrow();
    expect(observed.keySum()).toBeGreaterThan(0);
    expect(observed.disposed()).toBe(1);
  });

  it("deriveEnrollmentPsk rejects unrecognized secret kinds at runtime", () => {
    expect(() =>
      deriveEnrollmentPsk(node, { kind: "bogus" as "code", bytes: new Uint8Array(10) }, "env-1"),
    ).toThrow();
    expect(() =>
      deriveEnrollmentPsk(node, { kind: "code", bytes: new Uint8Array(10) }, ""),
    ).toThrow();
  });

  it("sshCodeNoisePrologue rejects unrecognized patterns at runtime", () => {
    expect(() => sshCodeNoisePrologue("XXpsk2" as NoisePattern, "env-1")).toThrow();
    expect(() => sshCodeNoisePrologue("XXpsk3", "")).toThrow();
  });

  it("webCryptoNoisePrimitives fails fast when crypto.subtle is unavailable", () => {
    expect(() =>
      webCryptoNoisePrimitives({
        getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      } as Crypto),
    ).toThrow(WebCryptoUnavailable);
  });
});
