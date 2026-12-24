// @effect-diagnostics nodeBuiltinImport:off -- one small file, replaced in one step.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** Hermes's own command, below the folder of its release. */
const PROGRAM = "/home/.hermes/hermes-agent/.hermes/bin/hermes";

/**
 * The launcher of a managed Hermes release.
 * `@PROGRAM@` is Hermes's own command in that release.
 *
 * Hermes (1.0.8 and newer) keeps the record of its Python packages in `$HERMES_HOME/installs/<key>`
 * and, in a home that has one, looks for its tools in `$HERMES_HOME/tools`. Without both, every
 * home would download its own copy.
 */
export const HERMES_LAUNCHER = `#!/bin/sh
# Starts this Hermes release in any home, with the packages and tools it was installed with.
program="@PROGRAM@"
release=\${program%/hermes-agent/.hermes/bin/hermes}
# No step here may keep Hermes from starting.
(
  umask 077
  home=\${HERMES_HOME:-$HOME/.hermes}
  home=\${home%/}
  case $home in "~/"*) home=$HOME/\${home#??} ;; esac
  # A profile uses the record of the home it belongs to.
  case $home in
    "$HOME/.hermes/"*) home=$HOME/.hermes ;;
    */profiles/*) if [ "\${home##*/profiles/}" = "\${home##*/}" ]; then home=\${home%/profiles/*}; fi ;;
  esac
  for record in "$release"/installs/*; do
    key=\${record##*/}
    link=$home/installs/$key
    if [ ! -d "$record" ] || [ -e "$link" ]; then continue; fi
    mkdir -p "$home/installs"
    if [ -L "$link" ]; then
      # Its folder is gone. Replaced in one step: another start may be reading it.
      new=$home/installs/.link-$$
      mkdir "$new"
      ln -s "$record" "$new/"
      mv -f "$new/$key" "$home/installs/"
      rm -f "$new/$key"
      rmdir "$new"
    else
      # Into the folder, so it fails if another start was first, and never follows its link.
      ln -s "$record" "$home/installs/"
    fi
  done
) >/dev/null 2>&1
if [ -f "$release/tools/facts.json" ]; then
  HERMES_RUNTIME_DIR=$release/tools
  export HERMES_RUNTIME_DIR
fi
exec "$program" "$@"
`;

/** What SSHCode wrote before. The Mac's had two spaces. */
const EARLIER = /^#!\/bin\/sh\nexec "([^"\n]+)" {1,2}"\$@"\n$/;

export function hermesLauncher(program: string) {
  if (!NodePath.isAbsolute(program) || /["$\x60\\\n]/.test(program))
    throw new Error("Invalid path");
  return HERMES_LAUNCHER.replace("@PROGRAM@", () => program);
}

/**
 * Gives the installed release at `command` today's launcher if an earlier SSHCode wrote its
 * launcher. Downloads nothing, and leaves any file SSHCode did not write alone. `root` is the
 * folder that holds SSHCode's own releases.
 */
export async function refreshHermesLauncher(command: string, root: string) {
  const inside = (await NodeFSP.realpath(root)) + "/";
  const file = await NodeFSP.realpath(command);
  if (!file.startsWith(inside)) return false;
  const read = async () => {
    const stat = await NodeFSP.lstat(file);
    return stat.isFile() && stat.size < 4096 && stat.uid === process.getuid?.()
      ? NodeFSP.readFile(file, "utf8")
      : "";
  };
  const before = await read();
  const program = EARLIER.exec(before)?.[1];
  if (!program?.endsWith(PROGRAM) || !(await NodeFSP.realpath(program)).startsWith(inside))
    return false;
  const next = file + "." + NodeCrypto.randomBytes(8).toString("hex");
  try {
    await NodeFSP.writeFile(next, hermesLauncher(program), { flag: "wx", mode: 0o700 });
    // An update may have put another release here meanwhile.
    if ((await read()) !== before) return false;
    await NodeFSP.rename(next, file);
    return true;
  } finally {
    await NodeFSP.rm(next, { force: true });
  }
}
