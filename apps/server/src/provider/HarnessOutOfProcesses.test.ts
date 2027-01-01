// @effect-diagnostics nodeBuiltinImport:off - a made-up installation in a temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import type { ProviderInstallation } from "@t3tools/provider-core/server/maintenance";
import { expect, it, vi } from "vite-plus/test";

// What macOS and Linux answer once this account has too many programs open.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const failing = { cwd: "/", uid: undefined };
  return {
    ...actual,
    spawn: (_file: string, _args: string[], options: object) => {
      const child = actual.spawn("/missing/program", [], { ...options, ...failing });
      child.prependOnceListener("error", (error: NodeJS.ErrnoException) => {
        error.code = "EAGAIN";
      });
      return child;
    },
  };
});

import { verifyStartup } from "./HarnessHandshake.ts";
import { installRelease, skipRelease } from "./HarnessRollout.ts";

const tempDir = useTempDirs();

it.runIf(NodePath.sep === "/")(
  "a release that could not be tried because too many programs were open is tried again",
  async () => {
    const home = NodeFS.realpathSync(tempDir("out-of-processes-"));
    const entry = NodePath.join(home, "tool");
    NodeFS.writeFileSync(entry, "old", { mode: 0o700 });
    const installation: ProviderInstallation = {
      key: "demo",
      root: NodePath.join(home, "releases"),
      entry,
      stage: async (folder) => {
        const file = NodePath.join(folder, "tool");
        NodeFS.writeFileSync(file, "new", { mode: 0o700 });
        return file;
      },
      check: (file, _version, signal) => verifyStartup("devin", file, signal),
    };
    const receipt = await installRelease(
      installation,
      "1.0.0",
      "1.0.1",
      async () => {},
      AbortSignal.timeout(12_000),
    );
    expect(receipt).toMatchObject({ phase: "failed", retryFetch: true });
    expect(skipRelease(receipt, "1.0.1", Date.parse(receipt.at) + 30 * 60_000)).toBe(false);
    expect(NodeFS.readFileSync(entry, "utf8")).toBe("old");
  },
);
