/**
 * Time compressed HTTP body decoding after decryption. Run with
 * node scripts/performance/encrypted-body.ts. No sockets or credentials.
 */
import * as NodeAssert from "node:assert";
import * as NodeZlib from "node:zlib";

import { createBodyInflater, INFLATE_STEP } from "../../packages/client-runtime/src/e2e/inflate.ts";

function fixture(bytes: number) {
  // Stable JSON lines with a mix of repeated prose and unique text.
  const lines: string[] = [];
  let length = 0;
  let seed = 13;
  while (length < bytes) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const line =
      JSON.stringify({
        sequence: lines.length,
        id: seed.toString(36),
        type: "message",
        text: "The tests completed successfully. Review the changes before continuing.",
      }) + "\n";
    length += line.length;
    lines.push(line);
  }
  return Buffer.from(lines.join(""));
}

function decode(compressed: Uint8Array, size: number) {
  const body = createBodyInflater(size);
  const parts: Uint8Array[] = [];
  // Match the input budget per pull in e2e/fetch.ts.
  for (let offset = 0; offset < compressed.length; offset += INFLATE_STEP) {
    parts.push(...body.push(compressed.subarray(offset, offset + INFLATE_STEP)));
  }
  parts.push(...body.finish());
  return parts;
}

for (const bytes of [64 << 10, 1 << 20, 5 << 20]) {
  const data = fixture(bytes);
  const compressed = new Uint8Array(NodeZlib.deflateRawSync(data));
  const times: number[] = [];
  let chunks = 0;
  for (let i = -2; i < 15; i++) {
    const start = performance.now();
    const parts = decode(compressed, data.length);
    const elapsed = performance.now() - start;
    if (i >= 0) times.push(elapsed);
    NodeAssert.ok(parts.every((part) => part.byteLength <= 65536));
    NodeAssert.ok(Buffer.concat(parts).equals(data));
    chunks = parts.length;
  }
  times.sort((a, b) => a - b);
  const percentile = (fraction: number) =>
    Number(times[Math.ceil(times.length * fraction) - 1]!.toFixed(3));
  process.stdout.write(
    JSON.stringify({
      bytes: data.length,
      compressed: compressed.length,
      chunks,
      samples: times.length,
      p50Ms: percentile(0.5),
      p90Ms: percentile(0.9),
    }) + "\n",
  );
}
