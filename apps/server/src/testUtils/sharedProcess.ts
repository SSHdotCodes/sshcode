// @effect-diagnostics nodeBuiltinImport:off - vitest loads this from the config, outside any
// Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import checkedFiles from "./sharedProcessFiles.json" with { type: "json" };

/** What only works, or only stays harmless, in a process that no other test file uses. */
const NEEDS_OWN_PROCESS = [
  // Replaced modules: the others already loaded the real ones.
  /\bvi\.(?:mock|doMock|hoisted|unmock|importMock|resetModules|useFakeTimers)\b/,
  // A changed process or global object.
  /\bprocess\.(?:on|once|addListener|prependListener|chdir|umask)\(/,
  /\bprocess\.(?!env\b)\w+(?:\.\w+)?\s*=(?!=)/,
  /\bObject\.defineProperty\((?:process|globalThis)\b/,
  /\b(?:globalThis|global)\.\w+\s*=(?!=)/,
  /\.prototype\.\w+\s*=(?!=)/,
  /\bsyncBuiltinESMExports\b/,
  // Measurements of the whole process.
  /\b(?:setFlagsFromString|getHeapStatistics|queryObjects|memoryUsage)\b/,
  // Waits until the whole process has no command or disk call out, also none that another file left.
  /\/FaultHarness\.ts"/,
  // Deletes the program it built after the first file that imports it.
  /\/acpMockAgent\.ts"/,
  // Said in a comment, with the reason.
  /\bneeds a process of its own\b/i,
];

/** The seed of a run that tries every file it can in one process, see update-test-shard-weights.ts. */
export const shareAllSeed = (): string | undefined => process.env.T3CODE_TEST_SHARE_ALL;

/**
 * The server test files that run one after another in one process. Most of a small file's time
 * goes into loading the server's 1,900 modules, which one process does once. A file joins the list
 * after it passed that way in random orders. Until then, or once it needs a process of its own, it
 * gets one, so a new test never has to think about this.
 */
export function sharedProcessFiles(root: string): ReadonlyArray<string> {
  const files =
    shareAllSeed() === undefined
      ? checkedFiles
      : NodeFS.globSync("{src,integration,scripts}/**/*.test.ts", { cwd: root }).map((file) =>
          file.replaceAll("\\", "/"),
        );
  return files.filter((file) => {
    try {
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      return !NEEDS_OWN_PROCESS.some((pattern) => pattern.test(source));
    } catch {
      // Renamed or removed since.
      return false;
    }
  });
}
