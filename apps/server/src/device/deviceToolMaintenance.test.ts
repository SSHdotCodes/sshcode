// @effect-diagnostics nodeBuiltinImport:off - tests the standalone SSH maintenance script.
import { describe, expect, it } from "@effect/vitest";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import { deviceToolMaintenanceScript, pruneLocalDeviceTools } from "./deviceToolMaintenance.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const makeTempDir = useTempDirs();

it.effect.each(["local", "ssh", "ssh prerelease"] as const)(
  "cleans up older prereleases without touching a newer release (%s)",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "device-prerelease-" });
      const base = AGENT_DEVICE_VERSION;
      const current = mode === "ssh prerelease" ? base + "-rc.10" : base;
      const required = [current, base + "-rc.2", "999.0.0-beta.1"];
      if (current !== base) required.push(base);
      const tools = NodePath.join(root, "tools");
      const parent = NodePath.join(tools, "agent-device");
      yield* Effect.promise(async () => {
        for (const version of [base + "-rc.1", ...required]) {
          const directory = NodePath.join(parent, version);
          await NodeFSP.mkdir(directory, { recursive: true });
          const marker = NodePath.join(directory, ".install-complete");
          await NodeFSP.writeFile(marker, version);
          const time = version === base + "-rc.1" ? 1 : 2;
          await NodeFSP.utimes(marker, time, time);
          await NodeFSP.utimes(directory, time, time);
        }
      });
      if (mode === "local") {
        yield* pruneLocalDeviceTools(root, "agent", {
          processes: Effect.succeed({ uses: () => false }),
        });
      } else {
        yield* Effect.promise(() =>
          exec(process.execPath, [
            "-e",
            deviceToolMaintenanceScript +
              `
          require("node:child_process").spawnSync = () => ({status:0, stdout:"idle"});
          pruneTools(${JSON.stringify(tools)}, [["agent-device", ${JSON.stringify(current)}]], false)
            .catch(() => process.exitCode = 1);`,
          ]),
        );
      }
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual(required.sort());
    }).pipe(Effect.provide(NodeServices.layer)),
);

describe.each([false, true])("device tool cleanup, flat=%s", (flat) => {
  it("keeps current, previous, active and incomplete installs, pruning unused completed versions", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-cleanup-"));
    const name = "expo-device-hub";
    const directory = (version: string) =>
      flat ? NodePath.join(root, `${name}@${version}`) : NodePath.join(root, name, version);
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]) {
        await NodeFSP.mkdir(directory(version), { recursive: true });
        if (version === "0.5.0") continue;
        const sentinel = NodePath.join(directory(version), ".install-complete");
        await NodeFSP.writeFile(sentinel, version);
        await NodeFSP.utimes(
          sentinel,
          Number(version.split(".")[1]),
          Number(version.split(".")[1]),
        );
      }
      const script =
        deviceToolMaintenanceScript +
        `
(async () => {
  const root = ${JSON.stringify(root)};
  await pruneTools(root, [['${name}', '0.6.0']], ${flat});
})().catch(error => { console.error(error); process.exitCode = 1; });`;
      await exec(process.execPath, [
        "-e",
        script,
        NodePath.join(directory("0.2.0"), "active-helper.cjs"),
      ]);
      await expect(NodeFSP.stat(directory("0.1.0"))).rejects.toThrow();
      await expect(NodeFSP.stat(directory("0.3.0"))).rejects.toThrow();
      for (const version of ["0.2.0", "0.4.0", "0.5.0", "0.6.0"])
        expect((await NodeFSP.stat(directory(version))).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("an older client keeps newer tool installs and its own previous version", async () => {
    const root = makeTempDir("device-newer-");
    const name = "agent-device";
    const parent = flat ? root : NodePath.join(root, name);
    const folder = (version: string) => (flat ? name + "@" + version : version);
    const keep = ["0.5.0", "0.6.0", "0.7.0", "0.10.0"];
    for (const version of ["0.4.0", ...keep]) {
      const directory = NodePath.join(parent, folder(version));
      await NodeFSP.mkdir(directory, { recursive: true });
      const sentinel = NodePath.join(directory, ".install-complete");
      await NodeFSP.writeFile(sentinel, version);
      const time = Number(version.split(".")[1]);
      await NodeFSP.utimes(sentinel, time, time);
    }
    await exec(process.execPath, [
      "-e",
      deviceToolMaintenanceScript +
        `
      require("node:child_process").spawnSync = () => ({status:0, stdout:"idle"});
      pruneTools(${JSON.stringify(root)}, [["${name}", "0.6.0"]], ${flat}).catch(() => process.exitCode = 1);`,
    ]);
    expect((await NodeFSP.readdir(parent)).sort()).toEqual(keep.map(folder).sort());
  });

  it("keeps every install when the process scan fails", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-scan-"));
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0"]) {
        const dir = flat
          ? NodePath.join(root, `expo-device-hub@${version}`)
          : NodePath.join(root, "expo-device-hub", version);
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), version);
      }
      await exec(process.execPath, [
        "-e",
        deviceToolMaintenanceScript +
          `
        require('node:child_process').spawnSync = () => ({ status: 1, stdout: '' });
        pruneTools(${JSON.stringify(root)}, [['expo-device-hub', '0.3.0']], ${flat}).catch(() => process.exitCode = 1);
      `,
      ]);
      const parent = flat ? root : NodePath.join(root, "expo-device-hub");
      expect((await NodeFSP.readdir(parent)).length).toBe(3);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not prune before the required version has completed installation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-cleanup-"));
    try {
      const dir = flat
        ? NodePath.join(root, "expo-device-hub@0.1.0")
        : NodePath.join(root, "expo-device-hub/0.1.0");
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), "0.1.0");
      await exec(process.execPath, [
        "-e",
        deviceToolMaintenanceScript +
          `pruneTools(${JSON.stringify(root)}, [['expo-device-hub','0.6.0']], ${flat}).catch(() => process.exitCode = 1);`,
      ]);
      expect((await NodeFSP.stat(dir)).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

it("serializes competing maintenance processes after reclaiming a stale lock", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-contention-"));
  try {
    const lock = NodePath.join(root, ".maintenance-lock");
    await NodeFSP.mkdir(lock);
    await NodeFSP.writeFile(
      NodePath.join(lock, "stale-owner.json"),
      JSON.stringify({ pid: 4194300, identity: "dead" }),
    );
    const script =
      deviceToolMaintenanceScript +
      `
(async () => {
  const root = ${JSON.stringify(root)};
  process.kill = pid => {
    if (pid === 4194300) throw Object.assign(new Error("owner exited"), { code: "ESRCH" });
    return true;
  };
  const marker = maintenancePath.join(root, 'critical-section');
  for (let attempt = 0; attempt < 8; attempt++) await withToolMaintenance(root, () => {
    maintenanceFs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
    for (let check = 0; check < 100; check++) {
      if (maintenanceFs.readFileSync(marker, 'utf8') !== String(process.pid)) throw Error('Overlapping maintenance');
    }
    maintenanceFs.unlinkSync(marker);
  });
})().catch(error => { console.error(error); process.exitCode = 1; });`;
    await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ["-e", script])));
    await expect(NodeFSP.stat(lock)).rejects.toThrow();
    expect(await NodeFSP.readdir(root)).toEqual([]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
