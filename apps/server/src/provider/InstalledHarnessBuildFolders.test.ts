// @effect-diagnostics nodeBuiltinImport:off -- A release folder on disk, as the updater makes it.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it, vi } from "vite-plus/test";

vi.mock("./MacSteeringTrust.ts", async (original) => ({
  ...(await original<typeof import("./MacSteeringTrust.ts")>()),
  stageMacSteering: async (_tool: string, _command: string, folder: string) => {
    const program = NodePath.join(folder, "steer/3.3.0/program");
    await NodeFSP.mkdir(NodePath.dirname(program), { recursive: true });
    await NodeFSP.writeFile(program, "program");
    await NodeFSP.mkdir(NodePath.join(folder, "work/source"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(folder, "home/cache"), "cache");
    // Vibe's own tests leave folders nobody may write to.
    const locked = NodePath.join(folder, "tmp/pytest/plugins");
    await NodeFSP.mkdir(locked, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(locked, "plugin.json"), "{}");
    await NodeFSP.chmod(locked, 0o500);
    const launch = NodePath.join(folder, "launch");
    await NodeFSP.writeFile(launch, "#!/bin/sh\n", { mode: 0o700 });
    return launch;
  },
}));
vi.mock("./MacHarnessIdentity.ts", () => ({ verifyMacHarnessIdentity: async () => "script" }));

import { identifyInstalledHarness, protectedInstall } from "./InstalledHarness.ts";

const tempDir = useTempDirs();

it("keeps the program of a steering release and not what it was built from", async () => {
  const home = await NodeFSP.realpath(tempDir("build-folders-"));
  const command = NodePath.join(home, ".t3/tools/vibe-steer/bin/vibe-steer");
  await NodeFSP.mkdir(NodePath.dirname(command), { recursive: true });
  await NodeFSP.writeFile(command, "the owner's first one");
  const target = identifyInstalledHarness("Mac", home, "acpRegistry", {
    agentId: "mistral-vibe",
    commandPath: command,
  })!;
  const folder = NodePath.join(home, "slot");
  await NodeFSP.mkdir(folder, { mode: 0o700 });
  const signal = new AbortController().signal;
  const launch = await protectedInstall(target).stage!(folder, "3.3.0", signal, "3.2.0");
  expect(launch).toBe(NodePath.join(folder, "launch"));
  expect((await NodeFSP.readdir(folder)).toSorted()).toEqual(["launch", "steer", "verified.json"]);
  expect(await NodeFSP.readFile(NodePath.join(folder, "steer/3.3.0/program"), "utf8")).toBe(
    "program",
  );
});
