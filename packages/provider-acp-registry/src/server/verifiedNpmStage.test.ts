// @effect-diagnostics nodeBuiltinImport:off -- Offline child process with an isolated fake npm.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { expect, it } from "vite-plus/test";
import { onlyDropsArguments, verifiedNpmStage } from "./verifiedNpmStage.ts";

const integrity = "sha512-" + "A".repeat(86) + "==";
const name = "@qwen-code/qwen-code";
const nodeLauncher = "#!/usr/bin/env node\nprocess.exit(0)\n";
/** A fake npm whose package ships `launcher` as its `qwen` bin. */
const fakeNpm = (launcher: string | Uint8Array = nodeLauncher) => `#!/usr/bin/env node
const fs=require("node:fs");
if(!process.argv.includes("--ignore-scripts")) process.exit(5);
const pkg={name:"@qwen-code/qwen-code", version:"1.2.3",integrity:"${integrity}",resolved:"https://registry.npmjs.org/@qwen-code/qwen-code/-/qwen-code-1.2.3.tgz"};
if(process.argv[2]==="install") {
 fs.writeFileSync("package-lock.json",JSON.stringify({packages:{"":{},"node_modules/@qwen-code/qwen-code":pkg}}));
} else if(process.argv[2]==="ci"){
 fs.writeFileSync(process.env.HOME+"/ran-ci","yes");
 fs.mkdirSync("node_modules/.bin",{recursive:true});
 fs.mkdirSync("node_modules/@qwen-code/qwen-code",{recursive:true});
 fs.writeFileSync("node_modules/@qwen-code/qwen-code/package.json",JSON.stringify(pkg));
 fs.writeFileSync("node_modules/@qwen-code/qwen-code/qwen",Buffer.from("${Buffer.from(launcher).toString("base64")}","base64"),{mode:0o700});
 fs.symlinkSync("../@qwen-code/qwen-code/qwen","node_modules/.bin/qwen");
} else process.exit(4);
`;
const identity = { publisher: "sample", repo: "owner/repo", provenance: true, integrity };

/** Stages 1.2.3 over a verified 1.2.2 in a fresh directory, removed afterwards. */
function stage(
  options: {
    readonly change?: Partial<typeof identity>;
    readonly launcher?: string | Uint8Array;
    readonly prepare?: (paths: { readonly root: string; readonly dest: string }) => void;
  },
  check: (
    result: NodeChildProcess.SpawnSyncReturns<string>,
    paths: { readonly root: string; readonly dest: string },
  ) => void,
) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "qa-acp-release-"));
  try {
    const npm = NodePath.join(root, "npm"),
      previous = NodePath.join(root, "old"),
      dest = NodePath.join(root, "new");
    NodeFS.writeFileSync(npm, fakeNpm(options.launcher), { mode: 0o700 });
    NodeFS.mkdirSync(previous);
    NodeFS.writeFileSync(NodePath.join(previous, "verified-npm.json"), JSON.stringify(identity));
    options.prepare?.({ root, dest });
    const fixture =
      "process.stdout.write(" +
      JSON.stringify(JSON.stringify({ ...identity, ...options.change })) +
      ")";
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        verifiedNpmStage(fixture),
        npm,
        name,
        "qwen",
        "1.2.3",
        "1.2.2",
        previous,
        dest,
      ],
      {
        cwd: root,
        env: { PATH: NodePath.dirname(process.execPath) + ":/usr/bin:/bin", HOME: root },
        timeout: 10000,
        encoding: "utf8",
      },
    );
    check(result, { root, dest });
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(previous, "verified-npm.json"), "utf8")),
    ).toEqual(identity);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it.runIf(NodePath.sep === "/").each([
  ["valid", {}, true],
  ["changed publisher", { publisher: "different" }, false],
  ["lost provenance", { provenance: false }, false],
  ["different repo", { repo: "other/repo" }, false],
  ["integrity mismatch", { integrity: "another" }, false],
] as const)("verifies before ACP installation: %s", (_, change, success) =>
  stage({ change }, (result, { root, dest }) => {
    expect(result.status === 0).toBe(success);
    expect(NodeFS.existsSync(NodePath.join(root, "ran-ci"))).toBe(success);
    expect(NodeFS.existsSync(NodePath.join(dest, "bin/qwen"))).toBe(success);
    if (success) expect(result.stdout).toBe("provenance");
  }),
);

const machO = (magic: number) => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(magic, 0);
  return bytes;
};
const universal = Buffer.alloc(64);
universal.writeUInt32BE(0xcafebabe, 0);
universal.writeUInt32BE(2, 4);

// The Mac identity check limits these packages to script launchers. Both real
// releases ship a Node launcher, so anything else stops before publication.
it.runIf(NodePath.sep === "/").each([
  ["Node launcher", nodeLauncher, true],
  ["Node launcher with flags", "#!/usr/bin/env -S node --expose-gc\n", true],
  ["Mach-O 64-bit", machO(0xfeedfacf), false],
  ["Mach-O 32-bit", machO(0xfeedface), false],
  ["universal Mach-O", universal, false],
  ["ELF", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]), false],
  ["shell launcher", '#!/bin/sh\nexec "$(dirname "$0")/native" "$@"\n', false],
  ["another interpreter", "#!/usr/bin/env bun\n", false],
  ["no interpreter line", "process.exit(0)\n", false],
  ["empty file", "", false],
] as const)("publishes only a Node script launcher: %s", (_, launcher, success) =>
  stage({ launcher }, (result, { root, dest }) => {
    expect(NodeFS.existsSync(NodePath.join(root, "ran-ci"))).toBe(true);
    expect(result.status === 0).toBe(success);
    expect(NodeFS.existsSync(dest)).toBe(success);
    if (success) expect(result.stdout).toBe("provenance");
  }),
);

it.runIf(NodePath.sep === "/")("never replaces a directory it did not stage", () =>
  stage(
    {
      prepare: ({ dest }) => {
        NodeFS.mkdirSync(NodePath.join(dest, "bin"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dest, "bin/qwen"), "foreign");
      },
    },
    (result, { dest }) => {
      expect(result.status).not.toBe(0);
      expect(NodeFS.readdirSync(dest)).toEqual(["bin"]);
      expect(NodeFS.readFileSync(NodePath.join(dest, "bin/qwen"), "utf8")).toBe("foreign");
    },
  ),
);

it("lets a release drop a retired start-up flag, but not add, change or reorder one", () => {
  const prior = ["--acp", "--experimental-skills"];
  expect(onlyDropsArguments(["--acp"], prior)).toBe(true);
  expect(onlyDropsArguments(prior, prior)).toBe(true);
  expect(onlyDropsArguments([], [])).toBe(true);
  for (const next of [
    ["--acp", "--yolo"],
    ["--acp", "--experimental-skills", "--yolo"],
    ["--experimental-skills", "--acp"],
    ["--acp", "--acp"],
    ["--ACP"],
  ])
    expect(onlyDropsArguments(next, prior), next.join(" ")).toBe(false);
  expect(onlyDropsArguments(["--acp"], [])).toBe(false);
});
