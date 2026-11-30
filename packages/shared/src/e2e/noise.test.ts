import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { describe, expect, it, vi } from "vite-plus/test";

import cacophony from "./cacophony.vectors.json" with { type: "json" };
import { MAX_NOISE_MESSAGE_BYTES } from "./constants.ts";
import { fakeNoisePrimitives, readyHandshake } from "./fixtures.ts";
import { nodeNoisePrimitives as node } from "./node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  NoiseStaticKeyMismatch,
  sshCodeNoisePrologue,
  type NoiseHandshakeOptions,
  type NoisePattern,
} from "./noise.ts";
import { generateKeyPair, noblePrimitives, type NoisePrimitives } from "./primitives.ts";
import snow from "./snow.vectors.json" with { type: "json" };
import { webCryptoNoisePrimitives } from "./webCrypto.ts";

const web = webCryptoNoisePrimitives();
const psk = new Uint8Array(32).fill(75);
const initiatorKey = generateKeyPair(node);
const responderKey = generateKeyPair(node);
const payload = Uint8Array.of(11, 22, 33);

function pair(
  pattern: NoisePattern = "XXpsk3",
  initiator: NoisePrimitives = node,
  responder: NoisePrimitives = node,
  changes: {
    remotePsk?: Uint8Array;
    remotePrologue?: Uint8Array;
    expectedStatic?: Uint8Array;
    expectedClientStatic?: Uint8Array;
    typed?: boolean;
    authorize?: (key: Uint8Array) => boolean;
    initiatorIdentity?: NoiseIdentity;
    responderIdentity?: NoiseIdentity;
  } = {},
) {
  const prologue = sshCodeNoisePrologue(pattern, "test-environment");
  const i = createNoiseHandshake(initiator, {
    role: "initiator",
    prologue,
    identity: changes.initiatorIdentity ?? new NoiseIdentity(initiator, initiatorKey.privateKey),
    ...(changes.typed
      ? {}
      : { expectedRemoteStaticKey: changes.expectedStatic ?? responderKey.publicKey }),
    ...(pattern === "XXpsk3" ? { pattern, psk } : { pattern }),
  });
  const r = createNoiseHandshake(responder, {
    role: "responder",
    prologue: changes.remotePrologue ?? prologue,
    identity: changes.responderIdentity ?? new NoiseIdentity(responder, responderKey.privateKey),
    expectedRemoteStaticKey: changes.expectedClientStatic ?? initiatorKey.publicKey,
    ...(changes.authorize ? { authorizeRemoteStaticKey: changes.authorize } : {}),
    ...(pattern === "XXpsk3" ? { pattern, psk: changes.remotePsk ?? psk } : { pattern }),
  });
  return { i, r };
}

interface PublishedVector {
  protocol_name: string;
  init_psks?: string[];
  resp_psks?: string[];
  init_prologue: string;
  resp_prologue: string;
  init_ephemeral: string;
  resp_ephemeral: string;
  init_static: string;
  resp_static: string;
  handshake_hash?: string;
  messages: { payload: string; ciphertext: string }[];
}

describe("published Noise vectors", () => {
  const vectors: [string, PublishedVector][] = [
    ...cacophony.vectors.map((vector): [string, PublishedVector] => ["Cacophony", vector]),
    ...snow.vectors.map((vector): [string, PublishedVector] => ["Snow", vector]),
  ];
  it.each(
    vectors.flatMap(([source, vector]) => [
      [source, vector.protocol_name, "Node initiates", vector, node, web] as const,
      [source, vector.protocol_name, "WebCrypto initiates", vector, web, node] as const,
    ]),
  )("%s %s: %s", async (_source, _name, _orientation, vector, left, right) => {
    function peer(role: NoiseHandshakeOptions["role"]) {
      const init = role === "initiator";
      const fixedEphemeral = hexToBytes(init ? vector.init_ephemeral : vector.resp_ephemeral);
      const secret = init ? vector.init_psks?.[0] : vector.resp_psks?.[0];
      const provider = init ? left : right;
      return createNoiseHandshake(
        { ...provider, randomBytes: () => Uint8Array.from(fixedEphemeral) },
        {
          role,
          prologue: hexToBytes(init ? vector.init_prologue : vector.resp_prologue),
          identity: new NoiseIdentity(
            provider,
            hexToBytes(init ? vector.init_static : vector.resp_static),
          ),
          expectedRemoteStaticKey: node.publicKey(
            hexToBytes(init ? vector.resp_static : vector.init_static),
          ),
          ...(secret ? { pattern: "XXpsk3", psk: hexToBytes(secret) } : { pattern: "XX" }),
        },
      );
    }
    const i = peer("initiator");
    const r = peer("responder");
    for (const [index, msg] of vector.messages.slice(0, 3).entries()) {
      const [sender, receiver] = index % 2 === 0 ? [i, r] : [r, i];
      expect(bytesToHex(await sender.writeMessage(hexToBytes(msg.payload)))).toBe(msg.ciphertext);
      expect(bytesToHex(await receiver.readMessage(hexToBytes(msg.ciphertext)))).toBe(msg.payload);
    }
    const [ir, rr] = await Promise.all([readyHandshake(i), readyHandshake(r)]);
    expect(ir.handshakeHash).toEqual(rr.handshakeHash);
    if (vector.handshake_hash !== undefined) {
      expect(bytesToHex(ir.handshakeHash)).toBe(vector.handshake_hash);
    }
    expect(ir.remoteStaticKey).toEqual(node.publicKey(hexToBytes(vector.resp_static)));
    expect(rr.remoteStaticKey).toEqual(node.publicKey(hexToBytes(vector.init_static)));
    for (const [index, msg] of vector.messages.slice(3).entries()) {
      const [sender, receiver] =
        index % 2 === 0 ? [rr.transport, ir.transport] : [ir.transport, rr.transport];
      expect(bytesToHex(await sender.send(hexToBytes(msg.payload)))).toBe(msg.ciphertext);
      expect(bytesToHex(await receiver.receive(hexToBytes(msg.ciphertext)))).toBe(msg.payload);
    }
  });
});

describe("Noise handshakes", () => {
  const orientations = [
    ["XX", "Node initiates", node, web],
    ["XX", "WebCrypto initiates", web, node],
    ["XXpsk3", "Node initiates", node, web],
    ["XXpsk3", "WebCrypto initiates", web, node],
    ["XXpsk3", "pure double", fakeNoisePrimitives(1), fakeNoisePrimitives(2)],
  ] as const;

  it.each(orientations)("%s: %s", async (pattern, _, left, right) => {
    const { i, r } = pair(pattern, left, right);
    const m1 = await i.writeMessage();
    expect(m1.length).toBe(pattern === "XXpsk3" ? 48 : 32);
    expect(await r.readMessage(m1)).toHaveLength(0);
    expect(await i.readMessage(await r.writeMessage(payload))).toEqual(payload);
    expect(i.remoteStaticKey()).toEqual(responderKey.publicKey);
    i.remoteStaticKey()?.fill(0);
    expect(await r.readMessage(await i.writeMessage(payload))).toEqual(payload);
    const [a, b] = await Promise.all([readyHandshake(i), readyHandshake(r)]);
    expect(a.handshakeHash).toEqual(b.handshakeHash);
    expect(a.remoteStaticKey).toEqual(responderKey.publicKey);
    expect(b.remoteStaticKey).toEqual(initiatorKey.publicKey);
    const frame = { kind: 1, flags: 1, streamId: 0, data: payload };
    const [outbound, inbound] = await Promise.all([
      a.transport.sendRecord(frame),
      b.transport.sendRecord(frame),
    ]);
    expect(await a.transport.receiveRecord(inbound)).toEqual(frame);
    expect(await b.transport.receiveRecord(outbound)).toEqual(frame);
    await expect(i.finish()).rejects.toThrow();
  });

  it("fails at message 3, not message 1 or 2, with the wrong PSK", async () => {
    const { i, r } = pair("XXpsk3", node, web, { remotePsk: new Uint8Array(32) });
    await r.readMessage(await i.writeMessage());
    await i.readMessage(await r.writeMessage());
    const m3 = await i.writeMessage(payload);
    await expect(r.readMessage(m3)).rejects.toThrow();
    await expect(r.readMessage(m3)).rejects.toThrow();
    expect(r.remoteStaticKey()).toBeUndefined();
    await expect(r.finish()).rejects.toThrow();
  });

  it("fails a wrong Mac pin before the client can write message 3", async () => {
    const { i, r } = pair("XXpsk3", node, web, { expectedStatic: initiatorKey.publicKey });
    await r.readMessage(await i.writeMessage());
    await expect(i.readMessage(await r.writeMessage())).rejects.toBeInstanceOf(
      NoiseStaticKeyMismatch,
    );
    await expect(i.writeMessage()).rejects.toThrow();
    expect(i.remoteStaticKey()).toBeUndefined();
  });

  it("fails a wrong client pin without releasing message 3 plaintext", async () => {
    const { i, r } = pair("XX", web, node, { expectedClientStatic: responderKey.publicKey });
    await r.readMessage(await i.writeMessage());
    await i.readMessage(await r.writeMessage());
    await expect(r.readMessage(await i.writeMessage(payload))).rejects.toBeInstanceOf(
      NoiseStaticKeyMismatch,
    );
    expect(r.remoteStaticKey()).toBeUndefined();
    await expect(r.finish()).rejects.toThrow();
  });

  it.each(["XX", "XXpsk3"] as const)("rejects the wrong prologue in %s", async (pattern) => {
    const { i, r } = pair(pattern, node, web, {
      remotePrologue: sshCodeNoisePrologue(pattern, "another"),
    });
    const m1 = await i.writeMessage();
    if (pattern === "XXpsk3") {
      await expect(r.readMessage(m1)).rejects.toThrow();
    } else {
      await r.readMessage(m1);
      await expect(i.readMessage(await r.writeMessage())).rejects.toThrow();
    }
  });

  it.each([
    [1, 3],
    [1, 32],
    [1, 50],
    [2, 8],
    [2, 45],
    [2, 83],
    [2, 98],
    [3, 10],
    [3, 49],
    [3, 64],
  ])("rejects a flipped bit in XXpsk3 message %i at byte %i", async (message, offset) => {
    const { i, r } = pair();
    const route = [
      [i, r],
      [r, i],
      [i, r],
    ] as const;
    for (const [index, [sender, receiver]] of route.entries()) {
      const bytes = await sender.writeMessage(payload);
      if (message === index + 1) {
        bytes[offset] = bytes[offset]! ^ 1;
        await expect(receiver.readMessage(bytes)).rejects.toThrow();
        await expect(receiver.writeMessage()).rejects.toThrow();
        return;
      }
      await receiver.readMessage(bytes);
    }
  });

  it("detects plain XX message 1 tampering via message 2's authenticated transcript", async () => {
    const { i, r } = pair("XX");
    const m1 = await i.writeMessage(payload);
    m1[32] = m1[32]! ^ 1;
    await r.readMessage(m1);
    await expect(i.readMessage(await r.writeMessage())).rejects.toThrow();
  });

  it.each([2, 3])("rejects a flipped tag bit in plain XX message %i", async (number) => {
    const { i, r } = pair("XX");
    await r.readMessage(await i.writeMessage());
    const m2 = await r.writeMessage();
    if (number === 3) await i.readMessage(m2);
    const bytes = number === 2 ? m2 : await i.writeMessage();
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    await expect((number === 2 ? i : r).readMessage(bytes)).rejects.toThrow();
  });

  it.each([1, 2, 3])("rejects truncated message %i, even with an empty payload", async (number) => {
    const { i, r } = pair();
    const route = [
      [i, r],
      [r, i],
      [i, r],
    ] as const;
    for (const [index, [sender, receiver]] of route.entries()) {
      const bytes = await sender.writeMessage();
      if (number === index + 1) {
        await expect(receiver.readMessage(bytes.subarray(0, -1))).rejects.toThrow();
        await expect(receiver.readMessage(bytes)).rejects.toThrow();
        return;
      }
      await receiver.readMessage(bytes);
    }
  });

  it("enforces the Noise message size including tokens and tag", async () => {
    const { i, r } = pair();
    const maxPayload = new Uint8Array(MAX_NOISE_MESSAGE_BYTES - 48);
    const message = await i.writeMessage(maxPayload);
    expect(message).toHaveLength(MAX_NOISE_MESSAGE_BYTES);
    expect(await r.readMessage(message)).toEqual(maxPayload);
    const oversized = pair();
    await expect(oversized.i.writeMessage(new Uint8Array(maxPayload.length + 1))).rejects.toThrow();
    await expect(oversized.i.writeMessage()).rejects.toThrow();
    await expect(
      oversized.r.readMessage(new Uint8Array(MAX_NOISE_MESSAGE_BYTES + 1)),
    ).rejects.toThrow();
    await expect(oversized.r.readMessage(message)).rejects.toThrow();
  });

  it.each([
    ["Node", node],
    ["WebCrypto", web],
    ["zero-returning provider", { ...node, dh: () => new Uint8Array(32) }],
  ] as const)("rejects all-zero DH: %s", async (_, primitives) => {
    const { r } = pair("XX", node, primitives);
    await r.readMessage(new Uint8Array(32));
    await expect(r.writeMessage()).rejects.toThrow();
    await expect(r.finish()).rejects.toThrow();
  });

  it("poisons out-of-turn writes, reads, and premature split", async () => {
    const { i, r } = pair();
    await expect(i.readMessage(new Uint8Array(48))).rejects.toThrow();
    await expect(i.writeMessage()).rejects.toThrow();
    await expect(r.writeMessage()).rejects.toThrow();
    await expect(r.readMessage(new Uint8Array(48))).rejects.toThrow();
    const next = pair().i;
    await expect(next.finish()).rejects.toThrow();
    await expect(next.writeMessage()).rejects.toThrow();
  });

  it("refuses both calls on an overlapping async handshake write", async () => {
    const { i } = pair("XXpsk3", web);
    const results = await Promise.allSettled([i.writeMessage(), i.writeMessage()]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(i.remoteStaticKey()).toBeUndefined();
  });

  const lowOrder = [
    "00".repeat(32),
    "01" + "00".repeat(31),
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    "ec" + "ff".repeat(30) + "7f",
    "ed" + "ff".repeat(30) + "7f",
    "ee" + "ff".repeat(30) + "7f",
  ].flatMap((value) => {
    const point = hexToBytes(value);
    const alias = point.slice();
    alias[31] = alias[31]! | 0x80;
    return [point, alias];
  });

  async function lowOrderStaticExchange(
    token: "es" | "se",
    point: Uint8Array,
    receiver: NoisePrimitives,
  ) {
    // Forge internally consistent ciphertext using the all-zero shared secret.
    const sender = { ...node, equal: () => false };
    const malicious = { ...node, publicKey: () => point.slice(), dh: () => new Uint8Array(32) };
    const i = createNoiseHandshake(token === "se" ? sender : receiver, {
      role: "initiator",
      pattern: "XX",
      prologue: new Uint8Array(0),
      identity: new NoiseIdentity(token === "se" ? malicious : node, initiatorKey.privateKey),
    });
    const r = createNoiseHandshake(token === "es" ? sender : receiver, {
      role: "responder",
      pattern: "XX",
      prologue: new Uint8Array(0),
      identity: new NoiseIdentity(token === "es" ? malicious : node, responderKey.privateKey),
    });
    await r.readMessage(await i.writeMessage());
    if (token === "es") return { receiver: i, message: await r.writeMessage(payload) };
    await i.readMessage(await r.writeMessage());
    return { receiver: r, message: await i.writeMessage(payload) };
  }

  it.each(["es", "se"] as const)(
    "the forged %s fixture succeeds if zero DH is incorrectly accepted",
    async (token) => {
      const zero = new Uint8Array(32);
      const permissive: NoisePrimitives = {
        ...node,
        dh: (secret, peer) => (node.equal(peer, zero) ? zero.slice() : node.dh(secret, peer)),
        equal: () => false,
      };
      const { receiver, message } = await lowOrderStaticExchange(token, zero, permissive);
      expect(await receiver.readMessage(message)).toEqual(payload);
    },
  );

  it.each([
    ["Node", node],
    ["WebCrypto", web],
  ] as const)("rejects low-order X25519 points in ee, es and se: %s", async (_, provider) => {
    for (const point of lowOrder) {
      const { r: badEe } = pair("XX", node, provider);
      await badEe.readMessage(point);
      await expect(badEe.writeMessage()).rejects.toThrow("Noise handshake operation failed");

      for (const token of ["es", "se"] as const) {
        const forged = await lowOrderStaticExchange(token, point, provider);
        await expect(forged.receiver.readMessage(forged.message)).rejects.toThrow(
          "Noise handshake operation failed",
        );
        await expect(forged.receiver.finish()).rejects.toThrow();
      }
    }
  });

  it.each([
    ["Node", node],
    ["WebCrypto", web],
  ] as const)("rejects zero private X25519 inputs on %s", (_, provider) => {
    const zero = new Uint8Array(32);
    expect(() => provider.publicKey(zero)).toThrow("Invalid X25519 secret");
    expect(() => provider.dh(zero, responderKey.publicKey)).toThrow("Invalid X25519 secret");
  });

  it.each([
    ["Node", node],
    ["WebCrypto", web],
  ] as const)(
    "rejects a broken RNG before deriving the %s ephemeral public key",
    async (_, provider) => {
      const publicKey = vi.fn(() => initiatorKey.publicKey.slice());
      const handshake = createNoiseHandshake(
        { ...provider, publicKey, randomBytes: () => new Uint8Array(32) },
        {
          role: "initiator",
          pattern: "XX",
          prologue: new Uint8Array(0),
          identity: new NoiseIdentity(provider, initiatorKey.privateKey),
        },
      );
      await expect(handshake.writeMessage()).rejects.toThrow("Noise handshake operation failed");
      expect(publicKey).not.toHaveBeenCalled();
      await expect(handshake.writeMessage()).rejects.toThrow();
    },
  );

  it("cleans up the newly mixed handshake key if disposing the previous one throws", async () => {
    let imports = 0;
    const disposed: number[] = [];
    const faulty: NoisePrimitives = {
      ...node,
      async importAeadKey(raw) {
        const id = ++imports;
        const key = await node.importAeadKey(raw);
        return {
          ...key,
          dispose() {
            key.dispose?.();
            disposed.push(id);
            if (id === 1) throw new Error("Old handshake handle dispose failed");
          },
        };
      },
    };
    const { i, r } = pair("XXpsk3", faulty, node);
    await r.readMessage(await i.writeMessage());
    await expect(i.readMessage(await r.writeMessage())).rejects.toThrow(
      "Noise handshake operation failed",
    );
    expect(disposed).toEqual([1, 2]);
  });

  it("matches native and noble X25519 and rejects zero local identity keys", () => {
    for (let index = 0; index < 16; index++) {
      const a = node.randomBytes(32);
      const b = node.publicKey(node.randomBytes(32));
      expect(node.publicKey(a)).toEqual(noblePrimitives.publicKey(a));
      expect(node.dh(a, b)).toEqual(noblePrimitives.dh(a, b));
    }
    expect(() => node.publicKey(new Uint8Array(32))).toThrow("Invalid X25519 secret");
    expect(() => new NoiseIdentity(web, new Uint8Array(32))).toThrow("Invalid X25519 secret");
  });

  it("derives the static public key once for repeated connections", async () => {
    const publicKey = vi.fn(node.publicKey);
    const identity = new NoiseIdentity({ ...node, publicKey }, initiatorKey.privateKey);
    for (let index = 0; index < 2; index++) {
      const { i, r } = pair("XX", node, web, { initiatorIdentity: identity });
      await r.readMessage(await i.writeMessage());
      await i.readMessage(await r.writeMessage());
      await r.readMessage(await i.writeMessage());
      (await readyHandshake(i)).transport.close();
      (await readyHandshake(r)).transport.close();
    }
    expect(publicKey).toHaveBeenCalledTimes(1);
  });

  it("clears the handshake's PSK copy and temporary HKDF output, including Split", async () => {
    const outputs: Uint8Array[] = [];
    let pskCopy: Uint8Array | undefined;
    const traced: NoisePrimitives = {
      ...node,
      hkdf(input, salt, info, length) {
        if (length === 96) pskCopy = input;
        const output = node.hkdf(input, salt, info, length);
        outputs.push(output);
        return output;
      },
    };
    const { i, r } = pair("XXpsk3", traced, web);
    await r.readMessage(await i.writeMessage());
    await i.readMessage(await r.writeMessage());
    await r.readMessage(await i.writeMessage());
    expect(pskCopy).toEqual(new Uint8Array(32));
    expect(psk).toEqual(new Uint8Array(32).fill(75));
    const { transport: a } = await readyHandshake(i);
    const { transport: b } = await readyHandshake(r);
    expect(await b.receive(await a.send(payload))).toEqual(payload);
    expect(outputs.length).toBeGreaterThan(1);
    for (const output of outputs) expect(output).toEqual(new Uint8Array(output.length));
  });

  it("only checks the responder allow-list after authenticating message 3, before returning payload", async () => {
    const authorize = vi.fn(() => false);
    async function message3() {
      const { i, r } = pair("XXpsk3", web, node, { authorize });
      await r.readMessage(await i.writeMessage());
      await i.readMessage(await r.writeMessage());
      return { r, message: await i.writeMessage(payload) };
    }
    const forged = await message3();
    forged.message[forged.message.length - 1] = forged.message[forged.message.length - 1]! ^ 1;
    await expect(forged.r.readMessage(forged.message)).rejects.toThrow(
      "Noise handshake operation failed",
    );
    expect(authorize).not.toHaveBeenCalled();
    const denied = await message3();
    await expect(denied.r.readMessage(denied.message)).rejects.toBeInstanceOf(
      NoiseStaticKeyMismatch,
    );
    expect(authorize).toHaveBeenCalledExactlyOnceWith(initiatorKey.publicKey);
    await expect(denied.r.finish()).rejects.toThrow();
    authorize.mockReturnValue(true);
    const accepted = await message3();
    expect(await accepted.r.readMessage(accepted.message)).toEqual(payload);
  });

  it("typed enrollment exposes no final result, pin or sending methods until authenticated responder traffic", async () => {
    const { i, r } = pair("XXpsk3", web, node, { typed: true });
    await r.readMessage(await i.writeMessage());
    await i.readMessage(await r.writeMessage());
    expect(i.remoteStaticKey()).toBeUndefined();
    await r.readMessage(await i.writeMessage());
    const pending = await i.finish();
    if (pending.state !== "awaiting-responder") throw new Error("Expected typed enrollment");
    expect(pending).not.toHaveProperty("result");
    expect(pending).not.toHaveProperty("transport");
    const responder = await readyHandshake(r);
    const ready = { kind: 2, flags: 1, streamId: 0, data: payload };
    const record = await responder.transport.sendRecord(ready);
    const { result, firstRecord } = await pending.confirm(record);
    expect(firstRecord).toEqual(ready);
    expect(result.remoteStaticKey).toEqual(responderKey.publicKey);
    expect(
      await responder.transport.receiveRecord(await result.transport.sendRecord(ready)),
    ).toEqual(ready);
    expect(
      await result.transport.receiveRecord(await responder.transport.sendRecord(ready)),
    ).toEqual(ready);
    await expect(pending.confirm(record)).rejects.toThrow();
  });

  it("typed enrollment cannot confirm a first record from a responder with the wrong PSK", async () => {
    const { i, r } = pair("XXpsk3", web, node, { typed: true, remotePsk: new Uint8Array(32) });
    await r.readMessage(await i.writeMessage());
    await i.readMessage(await r.writeMessage());
    await expect(r.readMessage(await i.writeMessage())).rejects.toThrow();
    const pending = await i.finish();
    if (pending.state !== "awaiting-responder") throw new Error("Expected typed enrollment");
    await expect(pending.confirm(node.randomBytes(48))).rejects.toThrow();
    await expect(pending.confirm(node.randomBytes(48))).rejects.toThrow();
    await expect(i.finish()).rejects.toThrow();
  });

  it("close during an asynchronous WebCrypto write kills the handshake", async () => {
    const { i } = pair("XXpsk3", web);
    const pending = i.writeMessage();
    i.close();
    await expect(pending).rejects.toThrow();
    await expect(i.writeMessage()).rejects.toThrow();
  });

  it("does not interoperate across patterns even with one prologue", async () => {
    const prologue = sshCodeNoisePrologue("XX", "e");
    const i = createNoiseHandshake(node, {
      role: "initiator",
      pattern: "XX",
      prologue,
      identity: new NoiseIdentity(node, initiatorKey.privateKey),
    });
    const r = createNoiseHandshake(web, {
      role: "responder",
      pattern: "XXpsk3",
      prologue,
      psk,
      identity: new NoiseIdentity(web, responderKey.privateKey),
    });
    await expect(r.readMessage(await i.writeMessage())).rejects.toThrow();
  });
});
