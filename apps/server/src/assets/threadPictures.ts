// @effect-diagnostics nodeBuiltinImport:off -- Bounded no-follow reads and directory iteration on the folder's host.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { THREAD_PICTURE_MAX_BYTES, type DetectedThreadPicture } from "@t3tools/contracts";
import { vividColorFromSvgText } from "@t3tools/shared/sessionBoxes";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { pngPictureColor } from "@t3tools/shared/picturePng";
import * as NodeZlib from "node:zlib";
import * as NodeUtil from "node:util";
import * as NodeTimersPromises from "node:timers/promises";

const decompress = NodeUtil.promisify(NodeZlib.inflate);

const ignored = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv"]);
const pngMagic = Buffer.from("89504e470d0a1a0a", "hex");

export function threadPictureMimeType(bytes: Buffer): DetectedThreadPicture["mimeType"] | null {
  if (!bytes.length || bytes.length > THREAD_PICTURE_MAX_BYTES) return null;
  if (
    bytes.length >= 45 &&
    bytes.subarray(0, 8).equals(pngMagic) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString("latin1", 12, 16) === "IHDR" &&
    bytes.subarray(-8, -4).toString() === "IEND" &&
    readImageDimensions(bytes)
  )
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && readImageDimensions(bytes))
    return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6)) && readImageDimensions(bytes))
    return "image/gif";
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP" &&
    readImageDimensions(bytes)
  )
    return "image/webp";
  if (
    bytes.length >= 22 &&
    bytes.readUInt32LE() === 0x10000 &&
    bytes.readUInt16LE(4) > 0 &&
    bytes.readUInt32LE(18) + bytes.readUInt32LE(14) <= bytes.length
  )
    return "image/x-icon";
  if (bytes[0] !== 0xef && ![9, 10, 13, 32, 60].includes(bytes[0]!)) return null;
  let svg = bytes.toString("utf8").trim();
  if (/^<\?xml\s/u.test(svg)) {
    const end = svg.indexOf("?>");
    if (end < 0) return null;
    svg = svg.slice(end + 2).trimStart();
  }
  while (svg.startsWith("<!--")) {
    const end = svg.indexOf("-->", 4);
    if (end < 0) return null;
    svg = svg.slice(end + 3).trimStart();
  }
  if (
    !/^<svg(?=[\s/>])/u.test(svg) ||
    !/(?:<\/svg\s*>|\/>)$/u.test(svg) ||
    /<!DOCTYPE|<!ENTITY|<(?:\w+:)?(?:script|foreignObject)\b|\son[a-z]+\s*=/iu.test(svg)
  )
    return null;
  return "image/svg+xml";
}

export async function inspectThreadPicture(bytes: Buffer) {
  const mimeType = threadPictureMimeType(bytes);
  if (!mimeType) return null;
  const color =
    mimeType === "image/png"
      ? await pngPictureColor(
          bytes,
          (compressed, expected) =>
            decompress(compressed, { maxOutputLength: expected }).catch(() => null),
          NodeTimersPromises.setImmediate,
        )
      : mimeType === "image/svg+xml"
        ? vividColorFromSvgText(bytes.toString("utf8"))
        : null;
  return { mimeType, color };
}

/** The path must still refer to the same regular file in the canonical directory after open. */
export async function readThreadPictureFile(file: string): Promise<Buffer | null> {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0) | NodeFS.constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.size <= 0 ||
      info.size > THREAD_PICTURE_MAX_BYTES ||
      (await NodeFSP.realpath(file)) !== file
    )
      return null;
    const stat = await NodeFSP.stat(file);
    if (stat.ino !== info.ino || stat.dev !== info.dev) return null;
    const bytes = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    return count === info.size ? bytes.subarray(0, count) : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function candidate(name: string, parent: string) {
  return (
    /^(?:favicon\.(?:svg|png|ico)|icon\.(?:svg|png)|logo\.(?:svg|png|webp)|apple-touch-icon[^/]*\.png)$/i.test(
      name,
    ) ||
    (/\.(?:svg|png|webp|ico|gif|jpe?g)$/i.test(name) &&
      ((parent === "app" && /^icon\./i.test(name)) ||
        (["public", "assets"].includes(parent) && /icon|logo/i.test(name)) ||
        (parent === ".github" && /logo/i.test(name))))
  );
}

export async function listThreadPictureCandidates(cwd: string) {
  const root = await NodeFSP.realpath(cwd).catch(() => null);
  if (!root) return { root: cwd, entries: [] as string[] };
  const entries: string[] = [];
  const dirs = [{ dir: root, depth: 0 }];
  let visited = 0;
  for (const { dir, depth } of dirs) {
    if ((await NodeFSP.realpath(dir).catch(() => null)) !== dir) continue;
    const listing = await NodeFSP.opendir(dir).catch(() => null);
    if (!listing) continue;
    for await (const ent of listing) {
      if (++visited > 12_000) return { root, entries };
      const file = NodePath.join(dir, ent.name);
      if (ent.isDirectory() && depth < 2 && !ignored.has(ent.name.toLowerCase()))
        dirs.push({ dir: file, depth: depth + 1 });
      if (ent.isFile() && candidate(ent.name, NodePath.basename(dir)))
        entries.push(NodePath.relative(root, file));
    }
  }
  return { root, entries };
}

function pathScore(relative: string, title: string) {
  const words = new Set(title.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));
  const stem = relative
    .slice(0, relative.length - NodePath.extname(relative).length)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
  let score = 0;
  for (const word of words) if (stem.includes(word)) score += 100;
  if (/\.(?:svg|png)$/i.test(relative)) score += 12;
  if (/^favicon\./i.test(NodePath.basename(relative))) score += 2;
  return score;
}

function sizeScore(width: number, height: number) {
  const shorter = Math.min(width, height);
  if (!(shorter > 0)) return 0;
  return (shorter >= Math.max(width, height) * 0.8 ? 4 : 0) + (shorter >= 48 ? 2 : 0);
}

function pictureSizeScore(bytes: Buffer, mime: DetectedThreadPicture["mimeType"]) {
  if (mime === "image/x-icon") {
    // The same favicon can embed several sizes. Zero in an ICO directory means 256 pixels.
    const count = bytes.readUInt16LE(4);
    if (6 + count * 16 > bytes.length) return 0;
    let best = 0;
    for (let entry = 0; entry < count; entry++) {
      const offset = 6 + entry * 16;
      best = Math.max(best, sizeScore(bytes[offset] || 256, bytes[offset + 1] || 256));
    }
    return best;
  }
  if (mime === "image/svg+xml") {
    const root = /<svg(?=[\s/>])[^>]*>/u.exec(bytes.toString("utf8", 0, 8192))?.[0] ?? "";
    const width = /\swidth\s*=\s*["']([.\d]+)(?:px)?["']/u.exec(root)?.[1];
    const height = /\sheight\s*=\s*["']([.\d]+)(?:px)?["']/u.exec(root)?.[1];
    if (width && height) return sizeScore(Number(width), Number(height));
    const box = /\sviewBox\s*=\s*["']\s*[-.\d]+[\s,]+[-.\d]+[\s,]+([.\d]+)[\s,]+([.\d]+)/u.exec(
      root,
    );
    return box ? sizeScore(Number(box[1]), Number(box[2])) : 0;
  }
  const size = readImageDimensions(bytes);
  return size ? sizeScore(size.width, size.height) : 0;
}

export async function detectThreadPicture(
  cwd: string,
  title: string,
  listing?: Awaited<ReturnType<typeof listThreadPictureCandidates>>,
) {
  const { root, entries } = listing ?? (await listThreadPictureCandidates(cwd));
  const ranked = entries
    .map((relativePath) => ({ relativePath, score: pathScore(relativePath, title) }))
    .sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
  let best: { bytes: Buffer; relativePath: string; score: number } | null = null;
  for (const { relativePath, score } of ranked) {
    if (best && score + 6 <= best.score) break;
    const bytes = await readThreadPictureFile(NodePath.join(root, relativePath));
    if (!bytes) continue;
    const mime = threadPictureMimeType(bytes);
    if (!mime) continue;
    const total = score + pictureSizeScore(bytes, mime);
    if (!best || total > best.score) best = { bytes, relativePath, score: total };
  }
  if (!best) return null;
  const picture = await inspectThreadPicture(best.bytes);
  return picture && { ...picture, bytes: best.bytes, relativePath: best.relativePath };
}
