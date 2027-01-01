// @effect-diagnostics nodeBuiltinImport:off -- Runs the Mac's download step against a made-up npm.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { npmTrustScript } from "@t3tools/provider-core/server/HarnessNpmTrust";
import { expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({ npm: "", trust: "" }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    // The Mac's own Node, wherever this test runs.
    execFile: (file: string, ...rest: [string[], object, () => void]) =>
      actual.execFile(file === "/opt/homebrew/bin/node" ? process.execPath : file, ...rest),
  };
});
vi.mock("./MacHarnessArtifact.ts", async (original) => {
  const actual = await original<typeof import("./MacHarnessArtifact.ts")>();
  return {
    ...actual,
    get macNpmStage() {
      return actual.macNpmStage
        .replaceAll("/opt/homebrew/bin/npm", fake.npm)
        .replace(JSON.stringify(npmTrustScript), () => JSON.stringify(fake.trust));
    },
  };
});

import { identifyInstalledHarness, protectedInstall } from "./InstalledHarness.ts";
import { installRelease } from "./HarnessRollout.ts";

const tempDir = useTempDirs();
const npmError = (code: string) =>
  `echo "npm error code ${code}" >&2; echo "npm error A complete log of this run can be found in: /x" >&2; exit 1`;
const integrity = `sha512-${"A".repeat(86)}==`;
const published = JSON.stringify({
  name: "@opencode/cli",
  version: "2.1.0",
  "dist.integrity": integrity,
});
const lock = JSON.stringify({
  packages: {
    "": {},
    "node_modules/@opencode/cli": {
      version: "2.1.0",
      resolved: "https://registry.npmjs.org/@opencode/cli/-/cli-2.1.0.tgz",
      integrity,
    },
  },
});

it.runIf(NodePath.sep === "/").each([
  {
    what: "was withdrawn",
    npm: npmError("E404"),
    reason: "The release is no longer there to download.",
  },
  {
    what: "lost its connection",
    npm: npmError("ECONNRESET"),
    reason: "Could not reach the npm registry.",
  },
  {
    what: "could not write the install",
    npm: npmError("EACCES"),
    reason: "SSHCode lacks permission to update this installation",
  },
  {
    what: "filled the disk",
    npm: npmError("ENOSPC"),
    reason: "the disk is full. Free some space and try again",
  },
  {
    what: "changed between two looks",
    npm: `[ "$1" = view ] && echo '${published.replace("2.1.0", "2.2.0")}'`,
    reason: "The download did not match the published release.",
  },
  {
    what: "has another publisher",
    npm: `case "$1" in view) echo '${published}';; *) echo '${lock}' > package-lock.json;; esac`,
    trust: `process.stderr.write("npm trust: publisher changed\\n");process.exitCode = 1;`,
    reason: "The npm publisher or signing identity changed.",
  },
])("says why an update $what", async ({ npm, trust, reason }) => {
  const home = NodeFS.realpathSync(tempDir("harness-reasons-"));
  fake.npm = NodePath.join(home, "npm");
  fake.trust = trust ?? "";
  NodeFS.writeFileSync(fake.npm, `#!/bin/sh\n${npm}\n`, { mode: 0o755 });
  const command = NodePath.join(home, ".opencode/bin/opencode");
  NodeFS.mkdirSync(NodePath.dirname(command), { recursive: true });
  NodeFS.writeFileSync(command, "the version in use", { mode: 0o755 });
  NodeFS.mkdirSync(NodePath.join(home, ".t3/tools"), { recursive: true });
  const target = identifyInstalledHarness("Mac", home, "opencode", { binaryPath: command })!;
  const receipt = await installRelease(
    protectedInstall(target),
    "2.0.0",
    "2.1.0",
    async () => {},
    AbortSignal.timeout(20_000),
  );
  expect(receipt).toMatchObject({ phase: "failed", retryFetch: true, reason });
  expect(NodeFS.readFileSync(command, "utf8")).toBe("the version in use");
});
