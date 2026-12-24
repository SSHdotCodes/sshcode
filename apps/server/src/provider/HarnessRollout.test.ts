// @effect-diagnostics nodeBuiltinImport:off -- exercise actual NodeOS processes, symlinks and renames.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it, expect, vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  HarnessUpdateDeferredError,
  installRelease,
  undoUpdate,
  lastUpdate,
  skipRelease,
  recoverUpdate,
} from "./HarnessRollout.ts";
import { verifyStartup } from "./HarnessHandshake.ts";
import type { ProviderInstallation } from "@t3tools/provider-core/server/maintenance";

const versionOne = "2.0.0",
  versionTwo = "2.0.1";
const signal = () => AbortSignal.timeout(12000);
function mockHarness(version: string) {
  return `#!/bin/sh
if [ "$1" = --version ];then echo ${version};exit;fi
if [ "$1" = wait ];then echo ready;read -r _;echo ${version};exit;fi
read -r msg
case "$msg" in
 *initialize*) echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}';;
esac
`;
}
async function installed(
  test: (install: ProviderInstallation, restoreCount: () => number) => Promise<void>,
) {
  const dir = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harness-update-")),
  );
  try {
    const entry = NodePath.join(dir, "tool");
    const old = NodePath.join(dir, "old");
    await NodeFSP.writeFile(old, mockHarness(versionOne), { mode: 0o700 });
    await NodeFSP.symlink("old", entry);
    let restores = 0;
    return await test(
      {
        key: "demo",
        root: NodePath.join(dir, "releases"),
        entry,
        stage: async (folder, to) => {
          const file = NodePath.join(folder, "tool");
          await NodeFSP.writeFile(file, mockHarness(to), { mode: 0o700 });
          return file;
        },
        check: async (file, version, abort) => {
          if (
            NodeChildProcess.execFileSync(file, ["--version"], { encoding: "utf8" }).trim() !==
            version
          )
            throw Error("version");
          await verifyStartup("devin", file, abort);
        },
        restorePreferences: async () => {
          restores++;
        },
      },
      () => restores,
    );
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}
it.runIf(NodePath.sep === "/")("clears homes an earlier startup check left behind", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "leftover-"));
  const [old, fresh, other] = ["sshcode-handshake-old", "sshcode-handshake-new", "other"].map(
    (name) => NodePath.join(root, name),
  ) as [string, string, string];
  vi.stubEnv("TMPDIR", root);
  try {
    for (const dir of [old, fresh, other]) await NodeFSP.mkdir(dir);
    await NodeFSP.writeFile(NodePath.join(old, "file"), "x");
    const hourAgo = DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000 - 3600;
    for (const dir of [old, other]) await NodeFSP.utimes(dir, hourAgo, hourAgo);
    await verifyStartup("devin", "/usr/bin/false", new AbortController().signal).catch(() => {});
    expect((await NodeFSP.readdir(root)).toSorted()).toEqual(["other", "sshcode-handshake-new"]);
  } finally {
    vi.unstubAllEnvs();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
const unexpected = async () => {
  throw new Error("cannot use in-place updater");
};
it.runIf(NodePath.sep === "/")(
  "leaves a session running, takes the new version at next launch, and can undo",
  async () => {
    await installed(async (inst, restored) => {
      const previous = await NodeFSP.stat(inst.entry);
      const child = NodeChildProcess.spawn(inst.entry, ["wait"]);
      const read = () =>
        new Promise<string>((resolve, reject) => {
          child.stdout.once("data", (line: Buffer) => resolve(line.toString().trim()));
          child.stdout.once("error", reject);
        });
      try {
        expect(await read()).toBe("ready");
        const receipt = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
        expect(receipt.phase).toBe("updated");
        expect(await NodeFSP.readlink(NodePath.join(inst.root, receipt.id + ".previous"))).toBe(
          "old",
        );
        expect(receipt.backup).not.toBe(receipt.before);
        expect(restored()).toBe(1);
        expect((await NodeFSP.stat(inst.entry)).ino).not.toBe(previous.ino);
        expect(child.exitCode).toBeNull();
        const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
        const reply = read();
        child.stdin.end("\n");
        expect(await reply).toBe(versionOne);
        expect(await exit).toBe(0);
        await inst.check(inst.entry, versionTwo, signal());
        await expect(undoUpdate(inst, "0".repeat(32))).rejects.toThrow();
        expect((await undoUpdate(inst, receipt.id)).phase).toBe("undone");
        expect(await NodeFSP.readlink(inst.entry)).toBe("old");
        expect(restored()).toBe(2);
        expect(skipRelease(await lastUpdate(inst), versionTwo)).toBe(true);
        expect(skipRelease(await lastUpdate(inst), "2.0.2")).toBe(false);
        await expect(undoUpdate(inst, receipt.id)).rejects.toThrow();
      } finally {
        child.kill();
      }
    });
  },
);
for (const failure of ["handshake", "version", "preferences"]) {
  it.runIf(NodePath.sep === "/")(
    "verifies the previous install after failed " + failure,
    async () => {
      await installed(async (inst) => {
        const calls: string[] = [];
        const receipt = await installRelease(
          {
            ...inst,
            check: async (file, version, abort) => {
              calls.push(version);
              if (file === inst.entry && version === versionTwo) {
                if (failure === "handshake") return verifyStartup("devin", "/usr/bin/false", abort);
                if (failure === "version") return inst.check(file, "9.9.9", abort);
              }
              await inst.check(file, version, abort);
            },
            restorePreferences: async () => {
              if (failure === "preferences" && calls.length === 2) throw Error("changed");
            },
          },
          versionOne,
          versionTwo,
          unexpected,
          signal(),
        );
        expect(calls).toEqual([versionTwo, versionTwo, versionOne]);
        expect(receipt.phase).toBe("restored");
        await inst.check(inst.entry, versionOne, signal());
        expect(skipRelease(await lastUpdate(inst), versionTwo)).toBe(true);
      });
    },
  );
}
it.runIf(NodePath.sep === "/")(
  "recovers an interrupted activation and refuses to replace an external edit",
  async () => {
    await installed(async (inst) => {
      const first = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      expect(first.phase).toBe("updated");
      const file = NodePath.join(inst.root, "demo.json");
      await NodeFSP.writeFile(file, JSON.stringify({ ...first, phase: "checking" }));
      expect((await recoverUpdate(inst))?.phase).toBe("restored");
      // The original link is back but power failed before the receipt was saved.
      await NodeFSP.writeFile(file, JSON.stringify({ ...first, phase: "checking" }));
      expect((await recoverUpdate(inst))?.phase).toBe("restored");
      const second = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
      await NodeFSP.unlink(inst.entry);
      await NodeFSP.symlink("owner", inst.entry);
      await expect(undoUpdate(inst, second.id)).rejects.toThrow();
      expect(await NodeFSP.readlink(inst.entry)).toBe("owner");
    });
  },
);

it.runIf(NodePath.sep === "/")("keeps a regular launcher's inode intact for undo", async () => {
  await installed(async (inst) => {
    await NodeFSP.unlink(inst.entry);
    await NodeFSP.writeFile(inst.entry, mockHarness(versionOne), { mode: 0o700 });
    const old = await NodeFSP.stat(inst.entry);
    const result = await installRelease(inst, versionOne, versionTwo, unexpected, signal());
    expect(result.phase).toBe("updated");
    expect(result.backup).toBe(result.before);
    await undoUpdate(inst, result.id);
    expect((await NodeFSP.lstat(inst.entry)).ino).toBe(old.ino);
  });
});

it.runIf(NodePath.sep === "/")(
  "retries a failed download only once, never in the same pass",
  async () => {
    await installed(async (inst) => {
      const download = {
        ...inst,
        stage: async () => {
          throw new Error("network offline");
        },
      };
      const first = await installRelease(download, versionOne, versionTwo, unexpected, signal());
      expect(first.phase).toBe("failed");
      const at = DateTime.makeUnsafe(first.at).epochMilliseconds;
      expect(skipRelease(first, versionTwo, at)).toBe(true);
      expect(skipRelease(first, versionTwo, at + 30 * 60_000)).toBe(false);
      const second = await installRelease(download, versionOne, versionTwo, unexpected, signal());
      expect(skipRelease(second, versionTwo, at + 60 * 60_000)).toBe(true);
      await inst.check(inst.entry, versionOne, signal());
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "records why a refused release kept the current version",
  async () => {
    await installed(async (inst) => {
      const cause =
        "Steering patch 0001-steer.patch no longer applies (git exited with code 1: error: vibe/acp/agent.py: patch does not apply).";
      const refused: ProviderInstallation = {
        ...inst,
        sourceChecks: () => [],
        stage: async () => {
          throw new Error(cause + "\n" + "x".repeat(400));
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      const failed = await installRelease(refused, versionOne, versionTwo, unexpected, signal());
      expect(failed.phase).toBe("failed");
      expect(failed.reason?.startsWith(cause + " xxx")).toBe(true);
      expect(failed.reason?.length).toBe(240);
      // The saved record still reads back, so the reason survives a restart.
      expect((await lastUpdate(refused))?.reason).toBe(failed.reason);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "keeps the selected version until identity checks pass, then saves only the verified checks",
  async () => {
    await installed(async (inst) => {
      let trusted = false,
        launches = 0;
      const guarded: ProviderInstallation = {
        ...inst,
        sourceChecks: () => (trusted ? ["provenance", "team"] : []),
        check: async (...args) => {
          launches++;
          return inst.check(...args);
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      const failed = await installRelease(guarded, versionOne, versionTwo, unexpected, signal());
      expect(failed).toMatchObject({ phase: "failed", sourceRefused: true });
      expect((await lastUpdate(guarded))?.sourceRefused).toBe(true);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      expect(launches).toBe(0);
      trusted = true;
      const ok = await installRelease(guarded, versionOne, versionTwo, unexpected, signal());
      expect(launches).toBe(2);
      expect(ok.phase).toBe("updated");
      expect((await lastUpdate(guarded))?.sourceChecks).toEqual(["provenance", "team"]);
      await undoUpdate(guarded, ok.id);
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
    });
  },
);

it.runIf(NodePath.sep === "/")(
  "defers a busy stage without writing a failure record or blocking the next retry",
  async () => {
    await installed(async (inst) => {
      const busy: ProviderInstallation = {
        ...inst,
        sourceChecks: () => [],
        stage: async () => {
          throw new HarnessUpdateDeferredError("Another update is running on Tower.");
        },
      };
      const old = await NodeFSP.readlink(inst.entry);
      await expect(
        installRelease(busy, versionOne, versionTwo, unexpected, signal()),
      ).rejects.toBeInstanceOf(HarnessUpdateDeferredError);
      expect(await lastUpdate(busy)).toBeUndefined();
      expect(await NodeFSP.readlink(inst.entry)).toBe(old);
      // Staging slot was cleaned up.
      expect(await NodeFSP.readdir(inst.root)).toEqual([]);
    });
  },
);
