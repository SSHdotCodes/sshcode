import { describe, expect, it, vi } from "vite-plus/test";

/** Every shared-secret buffer the runtime handed to `node.ts`, as the runtime owns it. */
const runtimeSecrets = vi.hoisted(() => [] as Array<Uint8Array>);

// The test watches the buffers the runtime's ML-KEM returns.
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    encapsulate: (key: Parameters<typeof real.createPublicKey>[0]) => {
      const sent = real.encapsulate(key);
      runtimeSecrets.push(sent.sharedKey);
      return sent;
    },
    decapsulate: (key: Parameters<typeof real.createPrivateKey>[0], ciphertext: Uint8Array) => {
      const secret = real.decapsulate(key, ciphertext);
      runtimeSecrets.push(secret);
      return secret;
    },
  };
});

const { nodeMlKem768 } = await import("./node.ts");

describe("the server's ML-KEM shared secrets", () => {
  it("leaves no copy of a shared secret in the runtime's buffers", () => {
    // Bug covered: `node.ts` copied the runtime's `sharedKey` and decapsulation result and left
    // the originals readable until garbage collection, unlike every X25519 output beside them.
    const kem = nodeMlKem768();
    expect(kem).toBeDefined();
    // The load-time self-check ran one round trip of its own.
    expect(runtimeSecrets.length).toBeGreaterThanOrEqual(2);
    runtimeSecrets.length = 0;

    const pair = kem!.generateKeyPair();
    const sent = kem!.encapsulate(pair.publicKey);
    const received = pair.decapsulate(sent.ciphertext);
    pair.dispose();

    expect(received).toEqual(sent.sharedSecret);
    expect(sent.sharedSecret.some((byte) => byte !== 0)).toBe(true);
    expect(runtimeSecrets).toHaveLength(2);
    for (const secret of runtimeSecrets) {
      expect(secret).toHaveLength(32);
      expect(secret.every((byte) => byte === 0)).toBe(true);
    }
  });

  it("clears the self-check's secrets too", () => {
    runtimeSecrets.length = 0;
    expect(nodeMlKem768()).toBeDefined();
    expect(runtimeSecrets).toHaveLength(2);
    for (const secret of runtimeSecrets) {
      expect(secret.every((byte) => byte === 0)).toBe(true);
    }
  });
});
