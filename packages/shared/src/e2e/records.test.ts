import { bytesToHex } from "@noble/hashes/utils";
import { describe, expect, it, vi } from "vite-plus/test";

import { aesGcmNonce, EMPTY, REKEY_NONCE } from "./constants.ts";
import { fakeNoisePrimitives, sealWithRawKey } from "./fixtures.ts";
import { nodeNoisePrimitives as node } from "./node.ts";
import {
  decodeRecord,
  encodeRecord,
  MAX_RECORD_BYTES,
  MAX_RECORD_DATA_BYTES,
  prefixRecord,
  unprefixRecord,
} from "./records.ts";
import { createTransport, RECORD_LIMIT, REKEY_INTERVAL } from "./transport.ts";
import { webCryptoNoisePrimitives } from "./webCrypto.ts";

const web = webCryptoNoisePrimitives();
const forward = new Uint8Array(32).fill(19);
const reverse = new Uint8Array(32).fill(97);
const plaintext = Uint8Array.of(1, 2, 3, 4);
const frame = { kind: 1, flags: 1, streamId: 0, data: plaintext };
const seal = (key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array) =>
  sealWithRawKey(node, key, nonce, aad, data);

async function transports(sendCounter = 0, receiveCounter = sendCounter) {
  const [a, b] = await Promise.all([
    createTransport(node, forward, reverse, { send: sendCounter, receive: 0 }),
    createTransport(web, reverse, forward, {
      send: 0,
      receive: receiveCounter,
    }),
  ]);
  return { a, b };
}

describe("Noise transport", () => {
  it.each(["send", "receive"] as const)(
    "bounds the %s backlog and fails both directions closed",
    async (direction) => {
      const { a, b } = await transports();
      const ciphertext = await a.sendRecord(frame);
      const submit: () => Promise<unknown> =
        direction === "send" ? () => b.sendRecord(frame) : () => b.receiveRecord(ciphertext);
      const pending = Array.from({ length: 8 }, submit);
      const drained = Promise.allSettled(pending);
      await expect(submit()).rejects.toThrow(`Noise transport ${direction} queue limit exceeded`);
      expect((await drained).every(({ status }) => status === "rejected")).toBe(true);
      await expect(b.sendRecord(frame)).rejects.toThrow();
      await expect(b.receiveRecord(ciphertext)).rejects.toThrow();
    },
  );

  it("rejects a shared directional handle and disposes it once", async () => {
    const dispose = vi.fn();
    const handle = { seal: () => new Uint8Array(16), open: () => EMPTY, dispose };
    await expect(
      createTransport({ ...node, importAeadKey: () => handle }, forward, reverse),
    ).rejects.toThrow("Noise transport requires distinct key handles");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("cleans up the new rekey handle if disposing the old one throws", async () => {
    const disposed: number[] = [];
    let imports = 0;
    const a = await createTransport(
      {
        ...node,
        importAeadKey() {
          const handleId = ++imports;
          return {
            seal: () => new Uint8Array(48),
            open: () => EMPTY,
            dispose() {
              disposed.push(handleId);
              if (handleId === 1) throw new Error("Old handle dispose failed");
            },
          };
        },
      },
      forward,
      reverse,
      { send: REKEY_INTERVAL, receive: 0 },
    );
    await expect(a.send(plaintext)).rejects.toThrow("Noise transport operation failed");
    expect(disposed.toSorted()).toEqual([1, 2, 3]);
    await expect(a.send(plaintext)).rejects.toThrow();
  });

  it.each([
    [0n, "000000000000000000000000"],
    [1n, "000000000000000000000001"],
    [0xffff_ffffn, "0000000000000000ffffffff"],
    [0x0123_4567_89ab_cdefn, "000000000123456789abcdef"],
    [REKEY_NONCE, "00000000ffffffffffffffff"],
  ])("encodes nonce %s as a big-endian u64", (counter, expected) => {
    expect(bytesToHex(aesGcmNonce(counter))).toBe(expected);
  });

  it.each([REKEY_INTERVAL, 2 * REKEY_INTERVAL])(
    "rekeys at boundary %i without resetting the nonce",
    async (boundary) => {
      const start = boundary - 1;
      const { a, b } = await transports(start);
      expect(await b.receive(await a.send(plaintext))).toEqual(plaintext);
      const crossed = await a.send(plaintext);
      const nextKey = (
        await seal(forward, aesGcmNonce(REKEY_NONCE), EMPTY, new Uint8Array(32))
      ).subarray(0, 32);
      expect(crossed).toEqual(await seal(nextKey, aesGcmNonce(boundary), EMPTY, plaintext));
      expect(await b.receive(crossed)).toEqual(plaintext);
      expect(await b.receive(await a.send(plaintext))).toEqual(plaintext);
      const reverseRecord = await b.send(plaintext);
      expect(reverseRecord).toEqual(await seal(reverse, aesGcmNonce(0), EMPTY, plaintext));
      expect(await a.receive(reverseRecord)).toEqual(plaintext);
    },
  );

  it("fails when the peer omits rekey at the same counter", async () => {
    const { b } = await transports(REKEY_INTERVAL);
    const stale = await seal(forward, aesGcmNonce(REKEY_INTERVAL), EMPTY, plaintext);
    await expect(b.receive(stale)).rejects.toThrow();
    await expect(b.send(plaintext)).rejects.toThrow();
  });

  it("permits the last legal nonce but never uses 2^32", async () => {
    const { a, b } = await transports(RECORD_LIMIT - 1);
    expect(await b.receive(await a.send(plaintext))).toEqual(plaintext);
    const illegal = await seal(forward, aesGcmNonce(RECORD_LIMIT), EMPTY, plaintext);
    await expect(a.send(plaintext)).rejects.toThrow();
    await expect(b.receive(illegal)).rejects.toThrow();
    await expect(
      a.receive(await seal(reverse, aesGcmNonce(0), EMPTY, plaintext)),
    ).rejects.toThrow();
    await expect(b.send(plaintext)).rejects.toThrow();
  });

  it.each(["replay", "reorder", "gap", "truncation", "oversize"] as const)(
    "rejects %s and never resumes",
    async (fault) => {
      const { a, b } = await transports();
      const first = await a.sendRecord(frame);
      const second = await a.sendRecord(frame);
      const third = await a.sendRecord(frame);
      if (fault === "replay" || fault === "gap")
        expect(await b.receiveRecord(first)).toEqual(frame);
      const invalid = {
        replay: first,
        reorder: second,
        gap: third,
        truncation: first.subarray(0, -1),
        oversize: new Uint8Array(MAX_RECORD_BYTES + 1),
      }[fault];
      await expect(b.receiveRecord(invalid)).rejects.toThrow();
      await expect(
        b.receiveRecord(fault === "replay" || fault === "gap" ? second : first),
      ).rejects.toThrow();
      await expect(b.sendRecord(frame)).rejects.toThrow();
    },
  );

  it("rejects every single-bit flip of a ciphertext with real AES-GCM", async () => {
    const valid = await (await transports()).a.sendRecord(frame);
    for (let bit = 0; bit < valid.length * 8; bit++) {
      const broken = valid.slice();
      const offset = bit >>> 3;
      broken[offset] = broken[offset]! ^ (1 << (bit & 7));
      const receiver = await createTransport(node, reverse, forward);
      await expect(receiver.receiveRecord(broken)).rejects.toThrow();
    }
  });

  it.each([
    [31, 32],
    [31, 26],
    [0, 0],
    [1, 0x10],
  ])(
    "poisons both directions on an authenticated malformed frame (byte %i)",
    async (index, value) => {
      const { a, b } = await transports();
      const malformed = encodeRecord(frame);
      malformed[index] = value;
      await expect(b.receiveRecord(await a.send(malformed))).rejects.toThrow();
      await expect(b.sendRecord(frame)).rejects.toThrow();
    },
  );

  it("queues overlapping sends and receives in submission order", async () => {
    const { a, b } = await transports(REKEY_INTERVAL - 1);
    const second = { ...frame, data: Uint8Array.of(5) };
    const [firstWire, secondWire] = await Promise.all([a.sendRecord(frame), a.sendRecord(second)]);
    expect(firstWire).not.toEqual(secondWire);
    expect(await Promise.all([b.receiveRecord(firstWire), b.receiveRecord(secondWire)])).toEqual([
      frame,
      second,
    ]);
  });

  it("fails all later queued operations after an invalid receive", async () => {
    const { a, b } = await transports();
    const first = await a.sendRecord(frame);
    const corrupt = first.slice();
    corrupt[0] = corrupt[0]! ^ 1;
    const results = await Promise.allSettled([b.receiveRecord(corrupt), b.receiveRecord(first)]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await expect(b.sendRecord(frame)).rejects.toThrow();
  });

  it.each(["receive", "rekey"] as const)(
    "close during an in-flight WebCrypto %s rejects",
    async (operation) => {
      const { promise: entered, resolve: started } = Promise.withResolvers<void>();
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const provider = {
        ...web,
        async importAeadKey(raw: Uint8Array) {
          const key = await web.importAeadKey(raw);
          return {
            async seal(nonce: Uint8Array, aad: Uint8Array, input: Uint8Array) {
              started();
              await gate;
              return key.seal(nonce, aad, input);
            },
            async open(nonce: Uint8Array, aad: Uint8Array, input: Uint8Array) {
              started();
              await gate;
              return key.open(nonce, aad, input);
            },
          };
        },
      };
      const b = await createTransport(provider, reverse, forward, {
        send: operation === "rekey" ? REKEY_INTERVAL : 0,
        receive: 0,
      });
      const pending =
        operation === "rekey"
          ? b.send(plaintext)
          : b.receive(await seal(forward, aesGcmNonce(0), EMPTY, plaintext));
      await entered;
      b.close();
      release();
      await expect(pending).rejects.toThrow();
      await expect(b.send(plaintext)).rejects.toThrow();
    },
  );

  it("imports two handles once and imports only the rekeyed direction at the boundary", async () => {
    const importAeadKey = vi.fn(web.importAeadKey);
    const a = await createTransport({ ...web, importAeadKey }, forward, reverse, {
      send: REKEY_INTERVAL - 1,
      receive: 0,
    });
    await a.send(plaintext);
    expect(importAeadKey).toHaveBeenCalledTimes(2);
    await a.send(plaintext);
    await a.send(plaintext);
    expect(importAeadKey).toHaveBeenCalledTimes(3);
  });

  it("rejects malformed rekey output and wipes it before returning", async () => {
    const malformed = new Uint8Array(47).fill(99);
    const a = await createTransport(
      {
        ...node,
        importAeadKey: () => ({
          seal: () => malformed,
          open: () => plaintext.slice(),
        }),
      },
      forward,
      reverse,
      { send: REKEY_INTERVAL, receive: 0 },
    );
    await expect(a.send(plaintext)).rejects.toThrow();
    expect(malformed).toEqual(new Uint8Array(47));
    await expect(a.send(plaintext)).rejects.toThrow();
  });

  it("clears successful rekey output and temporary record plaintext", async () => {
    let rekeyOutput: Uint8Array | undefined;
    let outboundPlaintext: Uint8Array | undefined;
    let inboundPlaintext: Uint8Array | undefined;
    const provider = {
      ...node,
      async importAeadKey(raw: Uint8Array) {
        const key = await node.importAeadKey(raw);
        return {
          async seal(nonce: Uint8Array, aad: Uint8Array, input: Uint8Array) {
            const output = await key.seal(nonce, aad, input);
            if (nonce.subarray(4).every((byte) => byte === 255)) rekeyOutput = output;
            else outboundPlaintext = input;
            return output;
          },
          async open(nonce: Uint8Array, aad: Uint8Array, input: Uint8Array) {
            inboundPlaintext = await key.open(nonce, aad, input);
            return inboundPlaintext;
          },
        };
      },
    };
    const a = await createTransport(provider, forward, reverse, {
      send: REKEY_INTERVAL,
      receive: 0,
    });
    const b = await createTransport(provider, reverse, forward, {
      send: 0,
      receive: REKEY_INTERVAL,
    });
    expect(await b.receiveRecord(await a.sendRecord(frame))).toEqual(frame);
    expect(rekeyOutput).toEqual(new Uint8Array(48));
    expect(outboundPlaintext).toEqual(new Uint8Array(32));
    expect(inboundPlaintext).toEqual(new Uint8Array(32));
  });

  it("copies mutable caller input before async encryption", async () => {
    const { a, b } = await transports();
    const mutable = plaintext.slice();
    const pending = b.send(mutable);
    mutable.fill(0);
    expect(await a.receive(await pending)).toEqual(plaintext);
  });

  it("round-trips the largest frame and rejects oversize data and raw payloads", async () => {
    const { a, b } = await transports();
    const largest = { ...frame, data: new Uint8Array(MAX_RECORD_DATA_BYTES) };
    const ciphertext = await a.sendRecord(largest);
    expect(ciphertext).toHaveLength(MAX_RECORD_BYTES);
    expect(await b.receiveRecord(ciphertext)).toEqual(largest);
    await expect(
      a.sendRecord({ ...largest, data: new Uint8Array(MAX_RECORD_DATA_BYTES + 1) }),
    ).rejects.toThrow();
    await expect(a.sendRecord(largest)).rejects.toThrow();
    await expect(b.send(new Uint8Array(MAX_RECORD_BYTES - 15))).rejects.toThrow();
  });
});

describe("record framing", () => {
  it("round-trips seeded payload sizes with canonical padding and an optional prefix", async () => {
    const { a, b } = await transports();
    const rng = fakeNoisePrimitives(387);
    const lengths = [
      0,
      1,
      24,
      25,
      26,
      31,
      32,
      33,
      ...Array.from({ length: 48 }, () => {
        const bytes = rng.randomBytes(2);
        return new DataView(bytes.buffer, bytes.byteOffset, 2).getUint16(0) % MAX_RECORD_DATA_BYTES;
      }),
    ];
    for (const size of lengths) {
      const input = { ...frame, streamId: 0xdead_beef, data: rng.randomBytes(size) };
      expect(encodeRecord(input).length % 32).toBe(0);
      const sealed = await a.sendRecord(input);
      const prefixed = prefixRecord(sealed);
      expect(new DataView(prefixed.buffer, prefixed.byteOffset).getUint16(0)).toBe(sealed.length);
      expect(await b.receiveRecord(unprefixRecord(prefixed))).toEqual(input);
    }
  });

  it("rejects malformed lengths, nonzero padding, unknown flags and unknown kinds", () => {
    const { data } = frame;
    expect(() => encodeRecord({ ...frame, flags: 0x10 })).toThrow();
    expect(() => encodeRecord({ ...frame, kind: 9 })).toThrow();
    expect(() => encodeRecord({ ...frame, streamId: -1 })).toThrow();
    const encoded = encodeRecord(frame);
    expect(() => decodeRecord(encoded.subarray(1))).toThrow();
    encoded[6 + data.length] = 1;
    expect(() => decodeRecord(encoded)).toThrow();
    encoded[6 + data.length] = 0;
    encoded[1] = 0x10;
    expect(() => decodeRecord(encoded)).toThrow();
    const framed = prefixRecord(new Uint8Array(16));
    framed[1] = 17;
    expect(() => unprefixRecord(framed)).toThrow();
    expect(() => unprefixRecord(Uint8Array.of(0))).toThrow();
    expect(() => prefixRecord(new Uint8Array(MAX_RECORD_BYTES + 1))).toThrow();
  });

  it("handles sliced frames, rejects out-of-range data and trailing stream bytes", () => {
    const padded = new Uint8Array(1 + 32);
    padded.set(encodeRecord(frame), 1);
    expect(decodeRecord(padded.subarray(1))).toEqual(frame);
    const tooMuchData = new Uint8Array(16_416);
    tooMuchData[0] = 1;
    expect(() => decodeRecord(tooMuchData)).toThrow();

    const prefixed = prefixRecord(new Uint8Array(16));
    const backing = new Uint8Array(prefixed.length + 2);
    backing.set(prefixed, 1);
    expect(unprefixRecord(backing.subarray(1, -1))).toEqual(new Uint8Array(16));
    expect(() => unprefixRecord(backing.subarray(1))).toThrow();
  });
});
