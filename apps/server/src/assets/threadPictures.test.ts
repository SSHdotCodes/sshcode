// @effect-diagnostics nodeBuiltinImport:off -- The detector fixtures include filesystem symlinks and generated PNG bytes.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { expect, it } from "vite-plus/test";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { detectThreadPicture, inspectThreadPicture } from "./threadPictures.ts";

const temp = useTempDirs();
const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="#ea1391" d="M0 0h64v64z"/></svg>',
);
function chunk(name: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
const header = Buffer.from("00000002000000020806000000", "hex");
// Sub, then Paeth. After the first red pixel every residual is zero.
const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", header),
  chunk(
    "IDAT",
    NodeZlib.deflateSync(Buffer.from([1, 255, 0, 0, 255, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0])),
  ),
  chunk("IEND", Buffer.alloc(0)),
]);
it("sniffs the contents and unfilters PNG pixels for the picture color", async () => {
  expect(await inspectThreadPicture(png)).toMatchObject({
    mimeType: "image/png",
    color: "#ff0000",
  });
  expect(await inspectThreadPicture(svg)).toMatchObject({
    mimeType: "image/svg+xml",
    color: "#ea1391",
  });
  for (const bytes of [
    Buffer.from("a pretend image.png"),
    Buffer.from("<html><svg/></html>"),
    Buffer.concat([svg, Buffer.alloc(1024 * 1024)]),
  ])
    expect(await inspectThreadPicture(bytes)).toBeNull();
});
it("prefers the chat title's compound path, excluding dependencies, oversized files and symlinks", async () => {
  const root = temp("logo-search-");
  const out = temp("outside-logo-");
  for (const folder of ["aitracker-site/public", "node_modules/x", "random", "AI/Tracker/public"])
    await NodeFSP.mkdir(NodePath.join(root, folder), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(root, "node_modules/x/logo.svg"), svg);
  await NodeFSP.writeFile(NodePath.join(root, "random/icon.png"), png);
  await NodeFSP.writeFile(NodePath.join(root, "aitracker-site/public/favicon.svg"), svg);
  await NodeFSP.writeFile(
    NodePath.join(root, "AI/Tracker/public/logo.svg"),
    Buffer.concat([svg, Buffer.alloc(1024 * 1024)]),
  );
  await NodeFSP.writeFile(NodePath.join(out, "logo.svg"), svg);
  await NodeFSP.symlink(out, NodePath.join(root, "AI-Tracker-Bot"));
  expect(await detectThreadPicture(root, "AI Tracker Bot megathread")).toMatchObject({
    relativePath: "aitracker-site/public/favicon.svg",
    color: "#ea1391",
  });
});

it("prefers a square icon at least 48 pixels wide when the title and file types tie", async () => {
  for (const ext of ["svg", "ico"]) {
    const root = temp("icon-geometry-");
    for (const [folder, width, height] of [
      ["a", 32, 32],
      ["b", 128, 24],
      ["c", 64, 64],
    ] as const) {
      await NodeFSP.mkdir(NodePath.join(root, folder));
      const entry = Buffer.alloc(22);
      entry.writeUInt16LE(1, 2);
      entry.writeUInt16LE(1, 4);
      entry[6] = width;
      entry[7] = height;
      entry.writeUInt32LE(png.length, 14);
      entry.writeUInt32LE(22, 18);
      const bytes =
        ext === "svg"
          ? Buffer.from('<svg width="' + width + 'px" height="' + height + '"/>')
          : Buffer.concat([entry, png]);
      await NodeFSP.writeFile(NodePath.join(root, folder, "favicon." + ext), bytes);
    }
    expect((await detectThreadPicture(root, "general"))?.relativePath).toBe(
      NodePath.join("c", "favicon." + ext),
    );
  }
});
