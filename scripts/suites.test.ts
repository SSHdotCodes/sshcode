// @effect-diagnostics nodeBuiltinImport:off - Run the contributor check against a disposable package.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";

const makeTempDir = useTempDirs();

it.skipIf(!NodeFS.existsSync("/bin/zsh"))(
  "fails instead of reporting success when it cannot read the package scripts",
  () => {
    const root = makeTempDir("suites-");
    const log = NodePath.join(root, "checks.log");
    NodeFS.writeFileSync(
      NodePath.join(root, "package.json"),
      JSON.stringify({ scripts: { test: "exit 1" } }),
    );
    const result = NodeChildProcess.spawnSync(
      NodePath.join(import.meta.dirname, "suites.sh"),
      [log, "."],
      { env: { SSHCODE_ROOT: root, PATH: root }, encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("jq");
    expect(NodeFS.readFileSync(log, "utf8")).not.toContain("SUITES_OK");
  },
);
