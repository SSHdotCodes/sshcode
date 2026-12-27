// @effect-diagnostics nodeBuiltinImport:off - makes links and folders for the real file system.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { describe, expect, it, vi } from "vite-plus/test";

import * as PathsAtHand from "./PathsAtHand.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const until = async (condition: () => boolean) => {
  while (!condition()) await turn();
};

describe("PathsAtHand", () => {
  const makeTempDir = useTempDirs();

  const makePaths = (isLocal: (place: string) => boolean = () => true) => {
    const asked: Array<string> = [];
    const paths = PathsAtHand.make((place) => {
      asked.push(place);
      return isLocal(place);
    });
    /** Runs `look`, then waits until its path was followed to where it leads. */
    const followed = async (look: () => void) => {
      look();
      const before = asked.length;
      await until(() => asked.length > before);
      await turn();
      return asked.at(-1);
    };
    return { ...paths, asked, followed };
  };

  it("counts a path once it was looked up twice and found to be local, there or not", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const paths = makePaths();
    const missing = NodePath.join(root, "no/such/file");
    for (const path of [root, missing]) {
      paths.lookedUp(path);
      expect(paths.has(path)).toBe(false);
      expect(await paths.followed(() => paths.lookedUp(path))).toBe(path);
      expect(paths.has(path)).toBe(true);
    }
  });

  it("never counts what lies on another kind of drive, nor a link that leads there", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const drive = NodePath.join(root, "drive");
    NodeFS.mkdirSync(NodePath.join(drive, "project"), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(drive, "project"), NodePath.join(root, "link"));
    const paths = makePaths((place) => !`${place}/`.startsWith(`${drive}/`));
    for (const name of ["drive", "drive/project", "drive/missing"]) {
      const path = NodePath.join(root, name);
      for (let look = 0; look < 5; look++) paths.lookedUp(path);
      await turn();
      expect(paths.has(path), name).toBe(false);
    }
    // Not even asked where they lead: the drive may hang by now.
    expect(new Set(paths.asked)).toEqual(new Set([drive, `${drive}/project`, `${drive}/missing`]));
    expect(paths.asked).toHaveLength(15);

    const link = NodePath.join(root, "link");
    paths.lookedUp(link);
    expect(await paths.followed(() => paths.lookedUp(link))).toBe(`${drive}/project`);
    expect(paths.has(link)).toBe(false);
    // Nor is the drive asked again at the next look.
    paths.asked.length = 0;
    paths.lookedUp(link);
    for (let i = 0; i < 20; i++) await turn();
    expect(paths.asked).toEqual([link]);
    expect(paths.has(link)).toBe(false);
  });

  it("never counts a link that leads nowhere on a drive, or only by way of one", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const at = (name: string) => NodePath.join(root, name);
    NodeFS.mkdirSync(at("drive/sub"), { recursive: true });
    NodeFS.mkdirSync(at("local/folder"), { recursive: true });
    NodeFS.symlinkSync(at("drive/missing"), at("local/dangling"));
    NodeFS.symlinkSync("../local/dangling/more", at("local/chain"));
    NodeFS.symlinkSync(at("local/folder"), at("drive/back"));
    NodeFS.symlinkSync("../drive/back", at("local/through"));
    NodeFS.symlinkSync(`${root}/drive/sub/../../local/folder`, at("local/back-out"));
    NodeFS.symlinkSync(`${root}/drive/missing/../../local/folder`, at("local/missing-back-out"));
    NodeFS.symlinkSync("loop", at("local/loop"));
    NodeFS.symlinkSync("missing", at("local/gone"));
    NodeFS.symlinkSync("./folder/../folder", at("local/link"));
    const paths = makePaths((place) => !`${place}/`.startsWith(`${root}/drive/`));
    const local = ["gone", "gone/below", "link", "link/below"];
    const names = [
      "dangling",
      "dangling/below",
      "chain",
      "through",
      "through/below",
      "back-out",
      "missing-back-out",
      "loop",
    ];
    for (const name of [...names, ...local]) {
      paths.lookedUp(at(`local/${name}`));
      paths.lookedUp(at(`local/${name}`));
    }
    await until(() => local.every((name) => paths.has(at(`local/${name}`))));
    // Those to a drive were followed first, and must have been found out by now.
    for (let i = 0; i < 100; i++) await turn();
    expect(names.filter((name) => paths.has(at(`local/${name}`)))).toEqual([]);
  });

  it("drops a local path on the first look after a link in the chain changes", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const at = (name: string) => NodePath.join(root, name);
    NodeFS.mkdirSync(at("local"));
    NodeFS.mkdirSync(at("drive"));
    NodeFS.symlinkSync("local", at("current"));
    NodeFS.symlinkSync("current", at("project"));
    const path = at("project/file");
    const paths = makePaths((place) => !place.startsWith(at("drive")));
    paths.lookedUp(path);
    await paths.followed(() => paths.lookedUp(path));
    expect(paths.has(path)).toBe(true);

    NodeFS.symlinkSync("drive", at("new"));
    NodeFS.renameSync(at("new"), at("current"));
    expect(paths.has(path)).toBe(false);

    NodeFS.symlinkSync("local", at("new"));
    NodeFS.renameSync(at("new"), at("current"));
    paths.lookedUp(path);
    await paths.followed(() => paths.lookedUp(path));
    expect(paths.has(path)).toBe(true);
    NodeFS.unlinkSync(at("project"));
    expect(paths.has(path)).toBe(false);
  });

  it("never follows a replaced ancestor directory into a drive when checking a link", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const at = (name: string) => NodePath.join(root, name);
    NodeFS.mkdirSync(at("local"));
    NodeFS.mkdirSync(at("sub"));
    NodeFS.mkdirSync(at("drive"));
    NodeFS.symlinkSync("../local", at("sub/link"));
    NodeFS.symlinkSync("../local", at("drive/link"));
    const path = at("sub/link/file");
    const paths = makePaths((place) => !`${place}/`.startsWith(`${at("drive")}/`));
    paths.lookedUp(path);
    await paths.followed(() => paths.lookedUp(path));
    expect(paths.has(path)).toBe(true);

    // Replace the ancestor folder `sub` with a link to `drive`.
    NodeFS.renameSync(at("sub"), at("sub-old"));
    NodeFS.symlinkSync("drive", at("sub"));
    expect(paths.has(path)).toBe(false);
  });

  it.each([true, false])(
    "drops an unchanged link when its target becomes a link to a drive (existed: %s)",
    async (exists) => {
      const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
      const at = (name: string) => NodePath.join(root, name);
      if (exists) NodeFS.mkdirSync(at("local"));
      NodeFS.mkdirSync(at("drive"));
      NodeFS.symlinkSync("local", at("link"));
      const path = at("link/file");
      const paths = makePaths((place) => !place.startsWith(at("drive")));
      paths.lookedUp(path);
      await paths.followed(() => paths.lookedUp(path));
      expect(paths.has(path)).toBe(true);

      if (exists) NodeFS.renameSync(at("local"), at("old"));
      NodeFS.symlinkSync("drive", at("local"));
      expect(paths.has(path)).toBe(false);
    },
  );

  it("no longer counts a path as soon as a drive is mounted over any of the way", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    const at = (name: string) => NodePath.join(root, name);
    for (const name of ["plain", "first", "last"]) NodeFS.mkdirSync(at(name));
    NodeFS.symlinkSync("first/link", at("link"));
    NodeFS.symlinkSync("../last", at("first/link"));
    let drive = "";
    const paths = makePaths((place) => drive === "" || !`${place}/`.startsWith(`${drive}/`));
    const all = ["plain", "plain/missing/file", "link", "link/missing/file"];
    for (const name of [...all, ...all]) paths.lookedUp(at(name));
    const counted = () => all.filter((name) => paths.has(at(name)));
    await until(() => counted().length === all.length);
    drive = at("plain");
    expect(counted()).toEqual(["link", "link/missing/file"]);
    drive = at("plain/missing");
    expect(counted()).toEqual(["plain", "link", "link/missing/file"]);
    for (const over of ["first", "last"]) {
      drive = at(over);
      expect(counted()).toEqual(["plain", "plain/missing/file"]);
    }
    drive = at("last/missing");
    expect(counted()).toEqual(["plain", "plain/missing/file", "link"]);
    drive = root;
    expect(counted()).toEqual([]);
  });

  it("finds out again where a path leads, and forgets one nobody asks for", async () => {
    const root = NodeFS.realpathSync(makeTempDir("at-hand-"));
    let local = true;
    const paths = makePaths(() => local);
    let now = 1_000;
    using _clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    paths.lookedUp(root);
    await paths.followed(() => paths.lookedUp(root));
    now += 9_000;
    expect(paths.has(root)).toBe(true);
    paths.asked.length = 0;
    for (let i = 0; i < 20; i++) await turn();
    expect(paths.asked).toEqual([]);
    now += 2_000;
    await paths.followed(() => expect(paths.has(root)).toBe(true));
    now += 15_000;
    await paths.followed(() => {
      expect(paths.has(root)).toBe(true);
      local = false;
    });
    local = true;
    expect(paths.has(root)).toBe(false);

    now += 11_000;
    paths.lookedUp(root);
    await paths.followed(() => paths.lookedUp(root));
    expect(paths.has(root)).toBe(true);
    now += 21_000;
    expect(paths.has(root)).toBe(false);
  });
});
