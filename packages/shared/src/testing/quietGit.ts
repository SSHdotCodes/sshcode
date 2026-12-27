// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";

// After a commit, merge or fetch Git starts `git maintenance run --auto --detach`, which outlives
// the command. In tests that doubles the cost of a commit, and its files appear in a temporary
// repository while the test removes it. Syncing those files to disk protects nothing either.
// Set as environment, so every Git a test starts sees it, whoever starts it.
const settings: ReadonlyArray<readonly [key: string, value: string]> = [
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
  ["core.fsync", "none"],
];

const existing = Number(process.env.GIT_CONFIG_COUNT ?? "0");
// Vitest's VM pool reloads setup modules for each file in the same process.
// Only reuse a matching suffix, since a later setting can override an earlier one.
const installed =
  existing >= settings.length &&
  settings.every(([key, value], index) => {
    const at = existing - settings.length + index;
    return (
      process.env[`GIT_CONFIG_KEY_${at}`] === key && process.env[`GIT_CONFIG_VALUE_${at}`] === value
    );
  });
if (!installed) {
  process.env.GIT_CONFIG_COUNT = String(existing + settings.length);
  settings.forEach(([key, value], index) => {
    process.env[`GIT_CONFIG_KEY_${existing + index}`] = key;
    process.env[`GIT_CONFIG_VALUE_${existing + index}`] = value;
  });
}

// `/usr/bin/git` on a Mac only finds the real Git and starts that, which more than doubles what
// each of the tests' many Git commands costs. The real one goes in front of it.
if (HostProcess.Platform.defaultValue() === "darwin") {
  const selected = "/var/db/xcode_select_link";
  const developerFolders = [
    ...(process.env.DEVELOPER_DIR ? [process.env.DEVELOPER_DIR] : []),
    ...(NodeFS.existsSync(selected) ? [NodeFS.readlinkSync(selected)] : []),
    "/Library/Developer/CommandLineTools",
  ];
  const tools = developerFolders
    .map((folder) => NodePath.join(folder, "usr/bin"))
    .find((folder) => NodeFS.existsSync(NodePath.join(folder, "git")));
  const path = (process.env.PATH ?? "").split(":");
  if (tools !== undefined && !path.includes(tools)) {
    process.env.PATH = path
      .flatMap((folder) => (folder === "/usr/bin" ? [tools, folder] : [folder]))
      .join(":");
  }
}
