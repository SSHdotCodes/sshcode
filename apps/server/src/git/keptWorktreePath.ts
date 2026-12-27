// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.stat follows links, including broken links.
import * as NodeFSP from "node:fs/promises";
import { parseKeptWorktreePaths } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/** A keep rule wins even if the ignore rules have changed or the file cannot be read. */
export const keptWorktreePath = Effect.fn("keptWorktreePath")(function* (
  cwd: string,
  setting: string | undefined,
) {
  const path = yield* Path.Path;
  const entries = parseKeptWorktreePaths(setting ?? "");
  if (!entries) return "invalid rule";
  for (const entry of entries) {
    let target = cwd;
    const parts = entry.split("/");
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part);
      const stat = yield* Effect.promise(() =>
        NodeFSP.lstat(target).catch((error: unknown) =>
          error instanceof Error && "code" in error && error.code === "ENOENT" ? undefined : null,
        ),
      );
      if (stat === undefined) break;
      // Never follow a link outside the checkout. Leave the whole folder alone.
      if (!stat || stat.isSymbolicLink() || index === parts.length - 1) return entry;
      if (!stat.isDirectory()) break;
    }
  }
  return null;
});
