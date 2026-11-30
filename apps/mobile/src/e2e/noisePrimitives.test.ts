import { describe, expect, it, vi } from "vite-plus/test";

import { nodeNoisePrimitives as node } from "@t3tools/shared/e2e/node";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import { createNoiseHandshake, NoiseIdentity } from "../../../../packages/shared/src/e2e/noise.ts";
import cacophony from "../../../../packages/shared/src/e2e/cacophony.vectors.json" with { type: "json" };
import snow from "../../../../packages/shared/src/e2e/snow.vectors.json" with { type: "json" };
import { createTransport, REKEY_INTERVAL } from "../../../../packages/shared/src/e2e/transport.ts";
import { webCryptoNoisePrimitives } from "@t3tools/shared/e2e/webCrypto";

import { expoNoisePrimitives, type ExpoNoiseAes } from "./noisePrimitives.ts";
import { phoneNoisePrimitives } from "./nativeNoisePrimitives.ts";

const requireNativeModule = vi.hoisted(() => vi.fn<(name: string) => unknown>());
vi.mock("expo", () => ({ requireNativeModule }));

function fakeExpoAes() {
  type Key = Awaited<ReturnType<ExpoNoiseAes["EncryptionKey"]["import"]>>;
  type Sealed = ReturnType<ExpoNoiseAes["SealedData"]["fromParts"]>;
  const keys = new Map<Key, Awaited<ReturnType<typeof node.importAeadKey>>>();
  const encrypted = new Map<Sealed, { nonce: Uint8Array; bytes: Uint8Array }>();
  const releaseKey = vi.fn();
  const releaseSealed = vi.fn();
  const empty = new Uint8Array();

  function recordBytes(value: unknown): Uint8Array {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error("Android options require a base64 string");
    }
    const decoded = Buffer.from(value, "base64");
    if (decoded.toString("base64") !== value) throw new Error("Invalid base64 option");
    return Uint8Array.from(decoded);
  }

  function sealed(nonce: Uint8Array, bytes: Uint8Array): Sealed {
    const result: Sealed = {
      async ciphertext(options) {
        if (!options.includeTag || !encrypted.has(result)) throw new Error("Invalid sealed data");
        return Uint8Array.from(bytes);
      },
      release() {
        if (!encrypted.delete(result)) throw new Error("Sealed data released twice");
        releaseSealed();
      },
    };
    encrypted.set(result, { nonce: Uint8Array.from(nonce), bytes: Uint8Array.from(bytes) });
    return result;
  }
  const aes = {
    EncryptionKey: {
      import: vi.fn(async (raw: Uint8Array) => {
        if (!(raw instanceof Uint8Array)) throw new Error("Expected a binary key");
        const imported = await node.importAeadKey(raw);
        const key: Key = {
          release() {
            if (!keys.delete(key)) throw new Error("AES key released twice");
            imported.dispose?.();
            releaseKey();
          },
        };
        keys.set(key, imported);
        return key;
      }),
    },
    SealedData: {
      fromParts: vi.fn((nonce: Uint8Array, bytes: Uint8Array, tagLength: number) => {
        if (!(nonce instanceof Uint8Array) || !(bytes instanceof Uint8Array)) {
          throw new Error("Expected binary sealed-data parts");
        }
        if (tagLength !== 16 || bytes.length < tagLength) throw new Error("Invalid tag");
        return sealed(nonce, bytes);
      }),
    },
    encryptAsync: vi.fn<ExpoNoiseAes["encryptAsync"]>(async (plain, key, options) => {
      if (!(plain instanceof Uint8Array)) throw new Error("Expected binary plaintext");
      const nonce = recordBytes(options.nonce);
      const aad = "additionalData" in options ? recordBytes(options.additionalData) : empty;
      return sealed(nonce, await keys.get(key)!.seal(nonce, aad, plain));
    }),
    decryptAsync: vi.fn<ExpoNoiseAes["decryptAsync"]>(async (record, key, options) => {
      const { nonce, bytes } = encrypted.get(record)!;
      const aad =
        options.additionalData === undefined ? empty : recordBytes(options.additionalData);
      return keys.get(key)!.open(nonce, aad, bytes);
    }),
  } satisfies ExpoNoiseAes;
  return { aes, releaseKey, releaseSealed, provider: expoNoisePrimitives(aes, node.randomBytes) };
}

const web = webCryptoNoisePrimitives();
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const matches = (left: Uint8Array, right: Uint8Array) => node.equal(left, right);

describe("E2 provider interoperability", () => {
  it("binds the native modules and encrypts only the sliced views", async () => {
    const { aes, releaseKey, releaseSealed } = fakeExpoAes();
    requireNativeModule.mockImplementation((name) => {
      if (name === "ExpoCryptoAES") return aes;
      if (name === "ExpoCrypto") return { getRandomValues: (bytes: Uint8Array) => bytes.fill(23) };
      throw new Error("Unexpected Expo module");
    });
    const phone = phoneNoisePrimitives();
    const raw = phone.randomBytes(34).subarray(1, -1);
    expect(raw.every((byte) => byte === 23)).toBe(true);
    const nonce = new Uint8Array(14).fill(9).subarray(1, -1);
    const aad = Uint8Array.of(0, 1, 255, 0).subarray(1, -1);
    const plain = Uint8Array.of(0, 3, 5, 7, 0).subarray(1, -1);
    const expected = await node.importAeadKey(raw);
    const actual = await phone.importAeadKey(raw);
    try {
      const sealed = await actual.seal(nonce, aad, plain);
      expect(matches(sealed, await expected.seal(nonce, aad, plain))).toBe(true);
      const framed = new Uint8Array(sealed.length + 2);
      framed.set(sealed, 1);
      expect(matches(await actual.open(nonce, aad, framed.subarray(1, -1)), plain)).toBe(true);
      expect(releaseSealed).toHaveBeenCalledTimes(2);
    } finally {
      raw.fill(0);
      actual.dispose?.();
      expected.dispose?.();
      requireNativeModule.mockReset();
    }
    expect(releaseKey).toHaveBeenCalledOnce();
  });

  it("releases native sealed data after ciphertext and decrypt failures", async () => {
    const { aes, provider, releaseSealed } = fakeExpoAes();
    const raw = new Uint8Array(32).fill(12);
    const handle = await provider.importAeadKey(raw);
    raw.fill(0);
    const nonce = new Uint8Array(12);
    const aad = new Uint8Array();
    const encrypt = aes.encryptAsync.getMockImplementation()!;
    aes.encryptAsync.mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args);
      return {
        ...sealed,
        async ciphertext() {
          throw new Error("Unreadable sealed data");
        },
      };
    });
    try {
      await expect(handle.seal(nonce, aad, Uint8Array.of(1))).rejects.toThrow(
        "Unreadable sealed data",
      );
      expect(releaseSealed).toHaveBeenCalledTimes(1);
      await expect(handle.open(nonce, aad, new Uint8Array(16))).rejects.toThrow();
      expect(releaseSealed).toHaveBeenCalledTimes(2);
    } finally {
      handle.dispose?.();
    }
  });

  it.each([...cacophony.vectors, ...snow.vectors])(
    "matches the published $protocol_name vector",
    async (vector) => {
      const { provider, aes, releaseKey } = fakeExpoAes();
      const pskHex = "init_psks" in vector ? vector.init_psks?.[0] : undefined;
      const psk = pskHex === undefined ? undefined : bytes(pskHex);
      for (const [init, resp] of [
        [provider, node],
        [web, provider],
      ] as const) {
        function peer(incoming: boolean, primitives: typeof node) {
          const ephemeral = bytes(incoming ? vector.resp_ephemeral : vector.init_ephemeral);
          const raw = bytes(incoming ? vector.resp_static : vector.init_static);
          const identity = new NoiseIdentity(primitives, raw);
          raw.fill(0);
          const handshake = createNoiseHandshake(
            { ...primitives, randomBytes: () => Uint8Array.from(ephemeral) },
            {
              role: incoming ? "responder" : "initiator",
              identity,
              prologue: bytes(incoming ? vector.resp_prologue : vector.init_prologue),
              expectedRemoteStaticKey: node.publicKey(
                bytes(incoming ? vector.init_static : vector.resp_static),
              ),
              ...(psk ? { pattern: "XXpsk3", psk } : { pattern: "XX" }),
            },
          );
          return {
            handshake,
            dispose: () => {
              handshake.close();
              identity.close();
              ephemeral.fill(0);
            },
          };
        }
        const i = peer(false, init);
        const r = peer(true, resp);
        try {
          for (const [index, message] of vector.messages.slice(0, 3).entries()) {
            const [sender, receiver] = index % 2 === 0 ? [i, r] : [r, i];
            const output = await sender.handshake.writeMessage(bytes(message.payload));
            expect(matches(output, bytes(message.ciphertext))).toBe(true);
            expect(
              matches(await receiver.handshake.readMessage(output), bytes(message.payload)),
            ).toBe(true);
          }
          const [left, right] = await Promise.all([i.handshake.finish(), r.handshake.finish()]);
          if (left.state !== "ready" || right.state !== "ready") throw new Error("Expected split");
          try {
            for (const [index, message] of vector.messages.slice(3).entries()) {
              const [send, receive] =
                index % 2 === 0 ? [right.result, left.result] : [left.result, right.result];
              const output = await send.transport.send(bytes(message.payload));
              expect(matches(output, bytes(message.ciphertext))).toBe(true);
              expect(matches(await receive.transport.receive(output), bytes(message.payload))).toBe(
                true,
              );
            }
          } finally {
            left.result.transport.close();
            right.result.transport.close();
          }
        } finally {
          i.dispose();
          r.dispose();
        }
      }
      psk?.fill(0);
      expect(releaseKey.mock.calls.length).toBe(aes.EncryptionKey.import.mock.calls.length);
    },
  );

  it.each([node, web, fakeExpoAes().provider])(
    "rejects low-order X25519 and truncated ciphertext",
    async (primitives: NoisePrimitives) => {
      const privateKey = new Uint8Array(32).fill(21);
      try {
        expect(() => primitives.dh(privateKey, new Uint8Array(32))).toThrow();
        const handle = await primitives.importAeadKey(privateKey);
        try {
          expect(() =>
            handle.open(new Uint8Array(12), new Uint8Array(), new Uint8Array(15)),
          ).toThrow("Truncated AES-GCM ciphertext");
        } finally {
          handle.dispose?.();
        }
      } finally {
        privateKey.fill(0);
      }
    },
  );

  it("rejects before native fromParts, imports once per direction, and releases at rekey and close", async () => {
    const { provider, aes, releaseKey, releaseSealed } = fakeExpoAes();
    const raw = new Uint8Array(32).fill(12);
    const probe = await provider.importAeadKey(raw);
    expect(() => probe.open(new Uint8Array(12), new Uint8Array(), new Uint8Array(15))).toThrow();
    expect(aes.SealedData.fromParts).not.toHaveBeenCalled();
    expect(aes.decryptAsync).not.toHaveBeenCalled();
    probe.dispose?.();
    const transport = await createTransport(provider, raw, raw, {
      send: REKEY_INTERVAL - 1,
      receive: REKEY_INTERVAL - 1,
    });
    raw.fill(0);
    try {
      for (let i = 0; i < 3; i++) {
        const encrypted = await transport.send(Uint8Array.of(i));
        expect((await transport.receive(encrypted))[0]).toBe(i);
      }
      expect(aes.EncryptionKey.import).toHaveBeenCalledTimes(5);
      expect(releaseKey).toHaveBeenCalledTimes(3);
      expect(releaseSealed).toHaveBeenCalledTimes(8);
    } finally {
      transport.close();
    }
    expect(releaseKey).toHaveBeenCalledTimes(5);
  });
});
