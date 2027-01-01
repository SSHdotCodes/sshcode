// @effect-diagnostics nodeBuiltinImport:off
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { diskFiles as NodeFSP } from "./diskFiles.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);

/** Where nothing refuses a taken name by itself. Somebody else has a moment to take it. */
export async function renameUnlessTaken(source: string, target: string) {
  const [from, taken] = await Promise.all([
    NodeFSP.lstat(source, { bigint: true }),
    NodeFSP.lstat(target, { bigint: true }).catch(() => null),
  ]);
  // "readme.md" can be in the way of "README.md" and still be the same file.
  if (taken && (taken.dev !== from.dev || taken.ino !== from.ino))
    throw Object.assign(new Error("Rename failed."), { code: "EEXIST" });
  await NodeFSP.rename(source, target);
}

// As in MoveFolderCleanup. Node's rename replaces a file or an empty directory,
// even one created between the last check and the rename, so it is the last resort:
// on Windows, without Python, and on a disk that does not know the exclusive one.
export async function renameExclusive(source: string, target: string) {
  const platform = HostProcess.Platform.defaultValue();
  let result: string;
  if (platform === "linux") {
    const code = [
      "import ctypes, errno, os, sys",
      "rename = ctypes.CDLL(None, use_errno=True).renameat2",
      "rc = rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1)",
      "print('OK' if rc == 0 else errno.errorcode[ctypes.get_errno()])",
    ].join("\n");
    result = await run("/usr/bin/python3", ["-I", "-S", "-c", code, source, target]).then(
      ({ stdout }) => stdout.trim(),
      () => "ENOSYS",
    );
  } else if (platform === "darwin") {
    const code =
      'ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]); function run(args) { return $.renamex_np(args[0], args[1], 4); }';
    const answer = await run("/usr/bin/osascript", [
      "-l",
      "JavaScript",
      "-e",
      code,
      source,
      target,
    ]).then(
      ({ stdout }) => stdout.trim(),
      () => "",
    );
    if (answer === "0") return;
    const from = await NodeFSP.lstat(source);
    const folder = await NodeFSP.stat(NodePath.dirname(target));
    result =
      from.dev !== folder.dev
        ? "EXDEV"
        : (await NodeFSP.lstat(target).catch(() => null))
          ? "EEXIST"
          : "ENOSYS";
  } else {
    result = "ENOSYS";
  }
  if (["ENOSYS", "EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(result))
    return renameUnlessTaken(source, target);
  if (result !== "OK") throw Object.assign(new Error("Rename failed."), { code: result });
}
