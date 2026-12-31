// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it } from "vite-plus/test";

import { renameExclusive, renameUnlessTaken } from "./renameExclusive.ts";

const makeTempDir = useTempDirs();

describe.each([
  ["this computer's own", renameExclusive],
  ["the one for Windows and disks without it", renameUnlessTaken],
])("%s", (_, rename) => {
  it("moves to a free name and leaves a taken one alone", async () => {
    const folder = makeTempDir("rename-");
    const at = (name: string) => NodePath.join(folder, name);
    NodeFS.writeFileSync(at("it's “é” $x.txt"), "mine");
    NodeFS.writeFileSync(at("taken.txt"), "theirs");
    NodeFS.mkdirSync(at("folder"));
    NodeFS.mkdirSync(at("empty"));
    await rename(at("it's “é” $x.txt"), at("free.txt"));
    await expect(rename(at("free.txt"), at("taken.txt"))).rejects.toMatchObject({ code: "EEXIST" });
    await expect(rename(at("folder"), at("empty"))).rejects.toMatchObject({ code: "EEXIST" });
    await expect(rename(at("gone"), at("new"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(NodeFS.readFileSync(at("free.txt"), "utf8")).toBe("mine");
    expect(NodeFS.readFileSync(at("taken.txt"), "utf8")).toBe("theirs");
    // The same file under other letters, which a Mac finds "taken" by itself.
    await rename(at("free.txt"), at("FREE.txt"));
    expect(NodeFS.readdirSync(folder).toSorted()).toEqual([
      "FREE.txt",
      "empty",
      "folder",
      "taken.txt",
    ]);
  });
});
