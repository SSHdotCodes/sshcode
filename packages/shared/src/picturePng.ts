import { vividColorFromRgba } from "./sessionBoxes/aura.ts";

const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function paeth(left: number, up: number, corner: number) {
  const p = left + up - corner;
  const distanceLeft = Math.abs(p - left);
  const distanceUp = Math.abs(p - up);
  const distanceCorner = Math.abs(p - corner);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceCorner) return left;
  return distanceUp <= distanceCorner ? up : corner;
}

/** Decode only a bounded raster, sampling at most 4096 pixels for its vivid color. */
export async function pngPictureColor(
  bytes: Uint8Array,
  inflate: (compressed: Uint8Array, expected: number) => Promise<Uint8Array | null>,
  yieldToIo?: () => Promise<void>,
): Promise<string | null> {
  if (bytes.length < 45) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0) !== 0x89504e47 ||
    view.getUint32(4) !== 0x0d0a1a0a ||
    view.getUint32(12) !== 0x49484452
  )
    return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const depth = bytes[24]!;
  const colorType = bytes[25]!;
  const channels = [1, 0, 3, 1, 2, 0, 4][colorType];
  if (
    !width ||
    !height ||
    !channels ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (depth < 8 && colorType !== 0 && colorType !== 3) ||
    (depth === 16 && colorType === 3) ||
    bytes[26] ||
    bytes[27] ||
    bytes[28]! > 1 ||
    width * height > 4_194_304
  )
    return null;
  const passes = bytes[28] ? adam7 : [[0, 0, 1, 1] as const];
  const bits = channels * depth;
  const stride = Math.ceil(bits / 8);
  const data: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  let transparency: DataView | undefined;
  for (let at = 8; at + 12 <= bytes.length;) {
    const end = at + 8 + view.getUint32(at);
    if (end + 4 > bytes.length) return null;
    const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const body = bytes.subarray(at + 8, end);
    if (name === "PLTE") palette = body;
    if (name === "tRNS") transparency = new DataView(body.buffer, body.byteOffset, body.byteLength);
    if (name === "IDAT") data.push(body);
    at = end + 4;
  }
  if (!data.length || (colorType === 3 && !palette)) return null;
  const sizes = passes.map(([x, y, dx, dy]) => ({
    w: Math.max(0, Math.ceil((width - x) / dx)),
    h: Math.max(0, Math.ceil((height - y) / dy)),
  }));
  const expected = sizes.reduce(
    (sum, { w, h }) => sum + (w ? (1 + Math.ceil((w * bits) / 8)) * h : 0),
    0,
  );
  if (!expected || expected > 32 * 1024 * 1024) return null;
  const compressed = new Uint8Array(data.reduce((size, chunk) => size + chunk.length, 0));
  let cursor = 0;
  for (const chunk of data) {
    compressed.set(chunk, cursor);
    cursor += chunk.length;
  }
  const raw = await inflate(compressed, expected);
  if (raw?.length !== expected) return null;
  const sampleInterval = Math.ceil((width * height) / 4096);
  const max = (1 << depth) - 1;
  const scale = (v: number) => Math.round((v * 255) / max);
  const sample: number[] = [];
  let offset = 0;
  let index = 0;
  let processed = 0;
  for (const { w, h } of sizes) {
    if (!w || !h) continue;
    const length = Math.ceil((w * bits) / 8);
    let previous: Uint8Array | undefined;
    for (let y = 0; y < h; y++) {
      const filter = raw[offset++]!;
      if (filter > 4) return null;
      const row = raw.subarray(offset, offset + length);
      offset += length;
      if (filter) {
        for (let i = 0; i < length; i++) {
          const left = row[i - stride] ?? 0;
          const up = previous?.[i] ?? 0;
          const predictor =
            filter === 1
              ? left
              : filter === 2
                ? up
                : filter === 3
                  ? (left + up) >> 1
                  : paeth(left, up, previous?.[i - stride] ?? 0);
          row[i] = row[i]! + predictor;
        }
      }
      const rowView = new DataView(row.buffer, row.byteOffset, row.byteLength);
      const value = (i: number) =>
        depth === 16
          ? rowView.getUint16(i * 2)
          : depth === 8
            ? row[i]!
            : (row[(i * depth) >> 3]! >> (8 - depth - ((i * depth) % 8))) & max;
      for (
        let x = (sampleInterval - (index % sampleInterval)) % sampleInterval;
        x < w;
        x += sampleInterval
      ) {
        const start = x * channels;
        const first = value(start);
        if (colorType === 3) {
          if (first * 3 + 2 >= palette!.length) return null;
          sample.push(
            palette![first * 3]!,
            palette![first * 3 + 1]!,
            palette![first * 3 + 2]!,
            transparency && first < transparency.byteLength ? transparency.getUint8(first) : 255,
          );
        } else if (colorType === 0 || colorType === 4) {
          const gray = scale(first);
          const alpha =
            colorType === 4
              ? scale(value(start + 1))
              : transparency?.byteLength === 2 && transparency.getUint16(0) === first
                ? 0
                : 255;
          sample.push(gray, gray, gray, alpha);
        } else {
          const green = value(start + 1);
          const blue = value(start + 2);
          const transparent =
            transparency?.byteLength === 6 &&
            first === transparency.getUint16(0) &&
            green === transparency.getUint16(2) &&
            blue === transparency.getUint16(4);
          sample.push(
            scale(first),
            scale(green),
            scale(blue),
            colorType === 6 ? scale(value(start + 3)) : transparent ? 0 : 255,
          );
        }
      }
      index += w;
      previous = row;
      processed += length;
      if (processed >= 256 * 1024) {
        processed = 0;
        await yieldToIo?.();
      }
    }
  }
  return vividColorFromRgba(sample);
}
