// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it, vi } from "vite-plus/test";

import { duplicateEntry, forgetOldDeletedEntries, moveEntry } from "./entryChanges.ts";

/** What another program does just before the name is taken. */
let meanwhile = () => {};
let sameDisk = false;
let afterCopy = () => {};
let mounted = "";
let failUnlinkAt = 0;
vi.mock("./diskFiles.ts", async (original) => {
  const { diskFiles: actual } = await original<typeof import("./diskFiles.ts")>();
  return {
    diskFiles: {
      ...actual,
      readFile: async (...args: Parameters<typeof actual.readFile>) =>
        mounted && args[0] === "/proc/self/mountinfo"
          ? `1 2 3:4 / ${mounted} rw - ext4 disk rw`
          : actual.readFile(...args),
      unlink: async (name: string) => {
        if (failUnlinkAt > 0 && --failUnlinkAt === 0)
          throw Object.assign(new Error("read only"), { code: "EACCES" });
        return actual.unlink(name);
      },
      cp: async (...args: Parameters<typeof actual.cp>) => {
        await actual.cp(...args);
        afterCopy();
      },
    },
  };
});
vi.mock("./renameExclusive.ts", async (original) => {
  const actual = await original<typeof import("./renameExclusive.ts")>();
  return {
    ...actual,
    // As between two disks.
    renameExclusive: async (from: string, to: string) => {
      if (
        NodePath.basename(NodePath.dirname(from)).startsWith(".sshcode-copy-") ||
        [from, to].some((name) => NodePath.basename(name).startsWith(".sshcode-moved-"))
      )
        return actual.renameExclusive(from, to);
      meanwhile();
      if (sameDisk) return actual.renameExclusive(from, to);
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    },
  };
});

const makeTempDir = useTempDirs();
const tree = (folder: string): Record<string, string> =>
  Object.fromEntries(
    NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => NodePath.join(entry.parentPath, entry.name))
      .map((file) => [NodePath.relative(folder, file), NodeFS.readFileSync(file, "utf8")]),
  );

function setup() {
  const folder = makeTempDir("entry-changes-");
  const at = (name: string) => NodePath.join(folder, name);
  meanwhile = () => {};
  afterCopy = () => {};
  mounted = "";
  failUnlinkAt = 0;
  sameDisk = false;
  NodeFS.mkdirSync(at("tool/bin"), { recursive: true });
  NodeFS.writeFileSync(at("tool/bin/run.sh"), "echo hi");
  NodeFS.writeFileSync(at("tool/bin/notes.txt"), "words");
  NodeFS.symlinkSync("bin/run.sh", at("tool/link"));
  NodeFS.chmodSync(at("tool/bin/run.sh"), 0o755);
  NodeFS.chmodSync(at("tool"), 0o750);
  return { folder, at };
}

it("takes a folder to another disk as it is", async () => {
  const { folder, at } = setup();
  await moveEntry(at("tool"), at("tools"));
  expect(tree(folder)).toEqual({ "tools/bin/run.sh": "echo hi", "tools/bin/notes.txt": "words" });
  expect(NodeFS.readlinkSync(at("tools/link"))).toBe("bin/run.sh");
  const mode = (name: string) => NodeFS.statSync(at(name)).mode & 0o777;
  expect([mode("tools"), mode("tools/bin/run.sh")]).toEqual([0o750, 0o755]);
});

it("leaves alone what another program puts there at the same moment", async () => {
  const { folder, at } = setup();
  meanwhile = () => {
    NodeFS.mkdirSync(at("tools"));
    NodeFS.writeFileSync(at("tools/theirs.txt"), "theirs");
  };
  await expect(moveEntry(at("tool"), at("tools"))).rejects.toThrow();
  meanwhile = () => NodeFS.writeFileSync(at("plan.txt"), "theirs");
  await expect(moveEntry(at("tool/bin/notes.txt"), at("plan.txt"))).rejects.toThrow();
  expect(tree(folder)).toEqual({
    "tool/bin/run.sh": "echo hi",
    "tool/bin/notes.txt": "words",
    "tools/theirs.txt": "theirs",
    "plan.txt": "theirs",
  });
});

it("copies a link as a link", async () => {
  const { at } = setup();
  expect(await duplicateEntry(at("tool/link"))).toBe(at("tool/link copy"));
  expect(NodeFS.readlinkSync(at("tool/link copy"))).toBe("bin/run.sh");
});

it("keeps a competing file even when moving on the same disk", async () => {
  const { at } = setup();
  sameDisk = true;
  meanwhile = () => NodeFS.writeFileSync(at("plan.txt"), "theirs");
  await expect(moveEntry(at("tool/bin/notes.txt"), at("plan.txt"))).rejects.toMatchObject({
    failure: "exists",
  });
  expect(NodeFS.readFileSync(at("plan.txt"), "utf8")).toBe("theirs");
  expect(NodeFS.readFileSync(at("tool/bin/notes.txt"), "utf8")).toBe("words");
});

it("keeps even an empty folder created just before a rename", async () => {
  const { at } = setup();
  sameDisk = true;
  meanwhile = () => NodeFS.mkdirSync(at("tools"));
  await expect(moveEntry(at("tool"), at("tools"))).rejects.toMatchObject({ failure: "exists" });
  expect(NodeFS.readdirSync(at("tools"))).toEqual([]);
  expect(NodeFS.readFileSync(at("tool/bin/notes.txt"), "utf8")).toBe("words");
});

it("keeps a folder changed during a move to another disk", async () => {
  const { at } = setup();
  afterCopy = () => {
    NodeFS.writeFileSync(at("tool/bin/notes.txt"), "the latest words");
    NodeFS.writeFileSync(at("tool/another"), "new");
  };
  await expect(moveEntry(at("tool"), at("tools"))).rejects.toThrow();
  expect(NodeFS.readFileSync(at("tool/bin/notes.txt"), "utf8")).toBe("the latest words");
  expect(NodeFS.readFileSync(at("tool/another"), "utf8")).toBe("new");
  expect(NodeFS.existsSync(at("tools"))).toBe(false);
});

it("never cleans up a competing file after an interrupted copy", async () => {
  const { at } = setup();
  afterCopy = () => {
    NodeFS.writeFileSync(at("plan.txt"), "theirs");
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  };
  await expect(moveEntry(at("tool/bin/notes.txt"), at("plan.txt"))).rejects.toThrow();
  expect(NodeFS.readFileSync(at("plan.txt"), "utf8")).toBe("theirs");
  expect(NodeFS.readFileSync(at("tool/bin/notes.txt"), "utf8")).toBe("words");
});

it("does not leave half of a hard-linked pair after a move across disks", async () => {
  const { at } = setup();
  NodeFS.linkSync(at("tool/bin/notes.txt"), at("tool/second"));
  await expect(moveEntry(at("tool"), at("tools"))).rejects.toThrow();
  expect(NodeFS.statSync(at("tool/bin/notes.txt")).ino).toBe(
    NodeFS.statSync(at("tool/second")).ino,
  );
  expect(NodeFS.existsSync(at("tools"))).toBe(false);
});

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "does not move a mounted folder with its parent",
  async () => {
    const { at } = setup();
    mounted = at("tool/bin");
    await expect(moveEntry(at("tool"), at("tools"))).rejects.toThrow();
    expect(NodeFS.readFileSync(at("tool/bin/notes.txt"), "utf8")).toBe("words");
    expect(NodeFS.existsSync(at("tools"))).toBe(false);
  },
);

it("leaves unrecognized backups alone when clearing old deletions", async () => {
  const { folder, at } = setup();
  const id = "00000000-0000-4000-8000-000000000002";
  NodeFS.renameSync(at("tool"), at(id));
  const now = NodeFS.statSync(at(id)).mtimeMs + 8 * 24 * 60 * 60 * 1000;
  await forgetOldDeletedEntries(folder, now);
  expect(NodeFS.readFileSync(at(id + "/bin/notes.txt"), "utf8")).toBe("words");
});

it("does not leave a half-deleted folder when cross-disk cleanup fails", async () => {
  const { at } = setup();
  failUnlinkAt = 2;
  const result = await moveEntry(at("tool"), at("tools")).then(
    () => "moved",
    () => "failed",
  );
  expect(failUnlinkAt).toBe(0);
  const folder = result === "moved" ? "tools" : "tool";
  expect(tree(at(folder))).toEqual({ "bin/run.sh": "echo hi", "bin/notes.txt": "words" });
  if (result === "moved") expect(NodeFS.existsSync(at("tool"))).toBe(false);
});
