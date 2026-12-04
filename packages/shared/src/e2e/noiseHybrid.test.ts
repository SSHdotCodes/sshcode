import { describe, expect, it } from "vite-plus/test";

import { readyHandshake } from "./fixtures.ts";
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES, type NoiseKem } from "./kem.ts";
import { nodeNoisePrimitives as node } from "./node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoisePattern,
} from "./noise.ts";
import { generateKeyPair, type NoisePrimitives } from "./primitives.ts";
import { Kind } from "./stream-protocol.ts";
import { webCryptoNoisePrimitives } from "./webCrypto.ts";

/**
 * The hybrid handshake (`hybrid: true`): Noise HFS with ML-KEM-768 beside X25519. No published
 * vectors exist for this pairing, so the two independent providers (the runtime's ML-KEM and
 * AES on one side, the portable library and WebCrypto on the other) check each other.
 */

const web = webCryptoNoisePrimitives();
const psk = new Uint8Array(32).fill(75);
const initiatorKey = generateKeyPair(node);
const responderKey = generateKeyPair(node);
const payload = Uint8Array.of(11, 22, 33);
const id = "hybrid-test";

interface Changes {
  readonly initiatorHybrid?: boolean;
  readonly responderHybrid?: boolean;
  readonly initiatorOffer?: number;
  readonly responderOffer?: number;
}

function pair(
  pattern: NoisePattern,
  initiator: NoisePrimitives,
  responder: NoisePrimitives,
  changes: Changes = {},
) {
  const keys = pattern === "XXpsk3" ? { pattern, psk } : { pattern };
  const i = createNoiseHandshake(initiator, {
    role: "initiator",
    prologue: sshCodeNoisePrologue(pattern, id, changes.initiatorOffer ?? 2),
    identity: new NoiseIdentity(initiator, initiatorKey.privateKey),
    expectedRemoteStaticKey: responderKey.publicKey,
    hybrid: changes.initiatorHybrid ?? true,
    ...keys,
  });
  const r = createNoiseHandshake(responder, {
    role: "responder",
    prologue: sshCodeNoisePrologue(pattern, id, changes.responderOffer ?? 2),
    identity: new NoiseIdentity(responder, responderKey.privateKey),
    expectedRemoteStaticKey: initiatorKey.publicKey,
    hybrid: changes.responderHybrid ?? true,
    ...keys,
  });
  return { i, r };
}

async function run(i: ReturnType<typeof pair>["i"], r: ReturnType<typeof pair>["r"]) {
  const m1 = await i.writeMessage();
  await r.readMessage(m1);
  const m2 = await r.writeMessage(payload);
  expect(await i.readMessage(m2)).toEqual(payload);
  const m3 = await i.writeMessage(payload);
  expect(await r.readMessage(m3)).toEqual(payload);
  const [client, server] = await Promise.all([readyHandshake(i), readyHandshake(r)]);
  return { m1, m2, m3, client, server };
}

const record = { kind: Kind.CONTROL, flags: 1, streamId: 0, data: Uint8Array.of(1, 2, 3) };

describe("the hybrid Noise handshake", () => {
  it.each([
    ["XX", node, web],
    ["XX", web, node],
    ["XXpsk3", node, web],
    ["XXpsk3", web, node],
  ] as const)("%s completes between independent providers", async (pattern, left, right) => {
    const { i, r } = pair(pattern, left, right);
    const { m1, m2, client, server } = await run(i, r);
    // e, e1 (under XXpsk3 the KEM key and the empty payload are sealed) / e, ekem1, s, payload.
    const sealed = pattern === "XXpsk3" ? 32 : 0;
    expect(m1).toHaveLength(32 + KEM_PUBLIC_KEY_BYTES + sealed);
    expect(m2).toHaveLength(32 + KEM_CIPHERTEXT_BYTES + 16 + 48 + payload.length + 16);
    expect(client.handshakeHash).toEqual(server.handshakeHash);
    expect(client.remoteStaticKey).toEqual(responderKey.publicKey);
    expect(server.remoteStaticKey).toEqual(initiatorKey.publicKey);
    // Keys agree in both directions.
    expect(
      await server.transport.receiveRecord(await client.transport.sendRecord(record)),
    ).toMatchObject({ data: record.data });
    expect(
      await client.transport.receiveRecord(await server.transport.sendRecord(record)),
    ).toMatchObject({ data: record.data });
    client.transport.close();
    server.transport.close();
  });

  it("the KEM secret is in the keys: with X25519 held fixed, another secret is another session", async () => {
    // What "safe while either holds" rests on. Every X25519 input is identical in the two
    // runs (same static keys, same ephemerals), as an attacker who broke X25519 would have
    // them; only the KEM secret differs. Bug covered: a secret computed and never mixed in.
    const fixedKem = (secretByte: number): NoiseKem => ({
      generateKeyPair: () => ({
        publicKey: new Uint8Array(KEM_PUBLIC_KEY_BYTES),
        decapsulate: () => new Uint8Array(32).fill(secretByte),
        dispose: () => {},
      }),
      encapsulate: () => ({
        ciphertext: new Uint8Array(KEM_CIPHERTEXT_BYTES),
        sharedSecret: new Uint8Array(32).fill(secretByte),
      }),
    });
    const fixedRandom = (byte: number) => (size: number) => new Uint8Array(size).fill(byte);
    const session = async (secretByte: number) => {
      const kem = fixedKem(secretByte);
      const { i, r } = pair(
        "XX",
        { ...node, kem, randomBytes: fixedRandom(7) },
        { ...node, kem, randomBytes: fixedRandom(9) },
      );
      const { m1, m2, client, server } = await run(i, r);
      const sent = await client.transport.sendRecord(record);
      client.transport.close();
      server.transport.close();
      return { m1, m2, hash: client.handshakeHash, sent };
    };
    const a = await session(1);
    const again = await session(1);
    const b = await session(2);
    // The harness is deterministic, so any difference below comes from the KEM secret alone.
    expect(again.m2).toEqual(a.m2);
    expect(again.sent).toEqual(a.sent);
    expect(b.m1).toEqual(a.m1);
    // The responder's static key is already sealed under it (message 2 after `ekem1`).
    expect(b.m2.subarray(0, 32 + KEM_CIPHERTEXT_BYTES + 16)).toEqual(
      a.m2.subarray(0, 32 + KEM_CIPHERTEXT_BYTES + 16),
    );
    expect(b.m2).not.toEqual(a.m2);
    expect(b.hash).not.toEqual(a.hash);
    expect(b.sent).not.toEqual(a.sent);
  });

  it("a wrong KEM secret on either side fails at message 2, before any static key is read", async () => {
    const lying: NoiseKem = {
      ...node.kem!,
      encapsulate: (key) => {
        const sent = node.kem!.encapsulate(key);
        return { ciphertext: sent.ciphertext, sharedSecret: new Uint8Array(32).fill(3) };
      },
    };
    const { i, r } = pair("XX", web, { ...node, kem: lying });
    await r.readMessage(await i.writeMessage());
    await expect(i.readMessage(await r.writeMessage(payload))).rejects.toThrow();
    expect(i.remoteStaticKey()).toBeUndefined();
  });

  it("never interoperates with the X25519-only handshake in either direction", async () => {
    // The pattern name is hashed in first, so a peer running the other pattern cannot be
    // talked into this one, or out of it, by cutting or padding messages.
    for (const [initiatorHybrid, responderHybrid] of [
      [true, false],
      [false, true],
    ] as const) {
      const { i, r } = pair("XX", web, node, { initiatorHybrid, responderHybrid });
      const m1 = await i.writeMessage();
      if (initiatorHybrid) {
        // The X25519-only responder reads the KEM key as a cleartext payload and answers;
        // its answer cannot be read, as the two transcripts already differ.
        expect(await r.readMessage(m1)).toHaveLength(KEM_PUBLIC_KEY_BYTES);
        await expect(i.readMessage(await r.writeMessage(payload))).rejects.toThrow();
      } else {
        await expect(r.readMessage(m1)).rejects.toThrow();
      }
    }
  });

  it("binds the initiator's offered version: a changed offer fails the handshake", async () => {
    const { i, r } = pair("XX", web, node, { initiatorOffer: 3, responderOffer: 2 });
    await r.readMessage(await i.writeMessage());
    await expect(i.readMessage(await r.writeMessage(payload))).rejects.toThrow();
    // And a version 1 prologue is a different transcript from every version 2 one.
    expect(sshCodeNoisePrologue("XX", id)).not.toEqual(sshCodeNoisePrologue("XX", id, 2));
    expect(sshCodeNoisePrologue("XX", id, 2)).not.toEqual(sshCodeNoisePrologue("XX", id, 3));
    for (const bad of [0, 1, 256, 2.5]) {
      expect(() => sshCodeNoisePrologue("XX", id, bad)).toThrow();
    }
  });

  it("refuses a KEM key or ciphertext changed on the way", async () => {
    // Message 1: the key is hashed in, so the change surfaces at message 2.
    {
      const { i, r } = pair("XX", web, node);
      const m1 = await i.writeMessage();
      m1[40] = m1[40]! ^ 1;
      const answered = await r.readMessage(m1).then(
        () => r.writeMessage(payload),
        () => undefined,
      );
      if (answered) await expect(i.readMessage(answered)).rejects.toThrow();
    }
    // Message 2: the ciphertext is sealed.
    {
      const { i, r } = pair("XX", web, node);
      await r.readMessage(await i.writeMessage());
      const m2 = await r.writeMessage(payload);
      m2[100] = m2[100]! ^ 1;
      await expect(i.readMessage(m2)).rejects.toThrow();
    }
  });

  it("needs a provider with ML-KEM, and says so when asked without one", () => {
    const { kem: _kem, ...classical } = node;
    expect(() =>
      createNoiseHandshake(classical, {
        role: "initiator",
        pattern: "XX",
        prologue: sshCodeNoisePrologue("XX", id, 2),
        identity: new NoiseIdentity(node, initiatorKey.privateKey),
        hybrid: true,
      }),
    ).toThrow("needs ML-KEM");
  });
});
