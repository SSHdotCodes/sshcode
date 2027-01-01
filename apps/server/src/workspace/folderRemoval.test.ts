// @effect-diagnostics nodeBuiltinImport:off -- Exercise a directory swap between stat and chmod.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it, vi } from "vite-plus/test";
import { openFolders, removeFolder } from "./folderRemoval.ts";

const temp = useTempDirs();
let swap = "";
let mount = "";
vi.mock("./diskFiles.ts", async (original) => {
  const { diskFiles: actual } = await original<typeof import("./diskFiles.ts")>();
  const diskFiles = {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) =>
      mount && args[0] === "/proc/self/mountinfo"
        ? `1 2 3:4 / ${mount.replaceAll(" ", "\\040")} rw - ext4 disk rw`
        : actual.readFile(...args),
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const stat = await actual.lstat(...args);
      if (swap && args[0] === swap) {
        const folder = swap;
        swap = "";
        await actual.rename(folder, folder + ".moved");
        await actual.symlink(folder + ".outside", folder);
      }
      return stat;
    },
  };
  return { diskFiles };
});

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "does not chmod a link target substituted after lstat",
  async () => {
    const folder = NodePath.join(temp("own-swap-"), "folder");
    for (const dir of [folder, folder + ".outside"]) {
      NodeFS.mkdirSync(dir);
      NodeFS.chmodSync(dir, 0o555);
    }
    swap = folder;
    await openFolders(folder).catch(() => {});
    expect(swap).toBe("");
    expect(NodeFS.statSync(folder + ".outside").mode & 0o777).toBe(0o555);
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "leaves a bind mount and its enclosing folder alone",
  async () => {
    const folder = NodeFS.realpathSync(temp("own-mounted-"));
    mount = NodePath.join(folder, "other disk");
    NodeFS.mkdirSync(mount);
    NodeFS.writeFileSync(NodePath.join(mount, "draft"), "mine");
    try {
      await expect(removeFolder(folder)).rejects.toThrow();
      expect(NodeFS.readFileSync(NodePath.join(mount, "draft"), "utf8")).toBe("mine");
    } finally {
      mount = "";
    }
  },
);
