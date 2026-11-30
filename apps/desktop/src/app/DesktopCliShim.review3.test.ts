// @effect-diagnostics nodeBuiltinImport:off - Runs the rendered launcher and the real `heavy` entry.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { renderCliShim } from "./DesktopCliShim.ts";

const SERVER_BIN = NodePath.resolve(import.meta.dirname, "../../../server/src/bin.ts");
// Set by the launching shell or macOS for every program; not part of what `heavy` controls.
const SHELL_BOOKKEEPING = new Set([
  "_",
  "SHLVL",
  "PWD",
  "OLDPWD",
  "__CF_USER_TEXT_ENCODING",
  "T3_HEAVY_SLOT",
]);

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

/** `"$T3CODE_CLI_PATH" heavy -- <print env>` through a launcher that runs the server CLI with Node. */
const heavyThroughShim = (callerEnv: Record<string, string>) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shim-r3-"));
  directories.push(root);
  const shim = NodePath.join(root, "bin", "t3");
  NodeFS.mkdirSync(NodePath.dirname(shim), { recursive: true });
  NodeFS.writeFileSync(
    shim,
    renderCliShim({
      target: { kind: "direct", executable: process.execPath, entry: SERVER_BIN },
      shimPath: shim,
      t3Home: NodePath.join(root, "home"),
    }),
    { mode: 0o755 },
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    T3CODE_HEAVY_QUEUE_DIR: NodePath.join(root, "queue"),
    ...callerEnv,
  };
  const result = NodeChildProcess.spawnSync(
    shim,
    ["heavy", "--", process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"],
    { env, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  const seen = JSON.parse(result.stdout) as Record<string, string>;
  const changed = [...new Set([...Object.keys(env), ...Object.keys(seen)])]
    .filter((key) => !SHELL_BOOKKEEPING.has(key) && env[key] !== seen[key])
    .sort();
  return { seen, changed };
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- the POSIX launcher only.
describe.skipIf(process.platform === "win32")(
  "t3 heavy through the real launcher (review 3)",
  () => {
    it("adds and drops nothing when the caller had none of the launcher's variables", () => {
      const { seen, changed } = heavyThroughShim({});
      expect(changed).toEqual([]);
      expect(seen.T3_HEAVY_SLOT).toBe("1");
    }, 60_000);

    it("keeps set-but-empty and awkward caller values exactly", () => {
      const { changed } = heavyThroughShim({
        T3CODE_HOME: "",
        ELECTRON_RUN_AS_NODE: "",
        T3CODE_CLI_PATH: `/a b/'q"$x\nline`,
      });
      expect(changed).toEqual([]);
    }, 60_000);

    it("ignores launcher markers the caller inherited from an earlier launcher run", () => {
      // A process started through the launcher (for example a server) passes its markers on.
      const { seen } = heavyThroughShim({
        T3CODE_SHIM_PRIOR_T3CODE_HOME: "/stale/home",
        T3CODE_CLI_PATH: "/caller/cli",
      });
      // The caller had no T3CODE_HOME; the command must not get one.
      expect(seen.T3CODE_HOME).toBeUndefined();
      expect(seen.T3CODE_CLI_PATH).toBe("/caller/cli");
    }, 60_000);
  },
);
