// @effect-diagnostics nodeBuiltinImport:off -- Hash a bounded local file before it leaves the server.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ServerProvider } from "@t3tools/contracts";

export function configuredCompactLimit(value: unknown): number | null | undefined {
  if (value == null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Compare home instructions without sending their contents, absolute paths,
 * project files or credentials. The managed machine note is expected to differ.
 * Missing is distinct from unreadable or too large to check. */
export const homeInstructions = Effect.fn("homeInstructions")(function* (
  folder: string,
  driver: "codex" | "claudeAgent",
): Effect.fn.Return<ServerProvider["homeInstructions"], never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = driver === "codex" ? ["AGENTS.override.md", "AGENTS.md"] : ["CLAUDE.md"];
  for (const name of names) {
    const file = path.join(folder, name);
    const stat = yield* fs
      .stat(file)
      .pipe(
        Effect.catch((error) =>
          Effect.succeed(error.reason._tag === "NotFound" ? null : undefined),
        ),
      );
    if (stat === null) continue;
    if (!stat || stat.type !== "File" || Number(stat.size) > 256 * 1024) return undefined;
    const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) return undefined;
    const text = raw.replaceAll("\r\n", "\n").trim();
    if (!text) continue;
    const at = text.search(/^## Running on a remote host\n\nYou are an SSHCode agent /mu);
    const managed =
      at >= 0 && !/\n#{1,6} /u.test(text.slice(at)) && text.slice(at).includes("Before GPU work");
    const common = managed ? text.slice(0, at).trimEnd() : text;
    return {
      name,
      signature: common ? NodeCrypto.createHash("sha256").update(common).digest("hex") : null,
      machineNote: managed,
    };
  }
  return null;
});
