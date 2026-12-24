// @effect-diagnostics nodeBuiltinImport:off - Vite config code; runs before any Effect runtime exists.
// What the dev server does differently in a QA sandbox, so that starting one again is quick.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const webRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));

/**
 * Keeps the React Compiler's output on disk. The compiler is most of a sandbox's start time
 * and several GB of its memory, and a later start of the same checkout would redo it on
 * identical files. An entry is found by the file's path and content, the compiler's version
 * and the Vite config that holds its options.
 */
export async function keepCompilerOutput<T extends { transform?: unknown }>(
  compiler: Promise<T>,
): Promise<T> {
  const plugin = await compiler;
  const transform = plugin.transform as { handler: (...args: Array<unknown>) => Promise<unknown> };
  const { handler } = transform;
  const directory = NodePath.join(webRoot, "node_modules/.cache/t3-qa-compiler");
  await NodeFSP.mkdir(directory, { recursive: true });
  // pnpm's resolved paths carry the versions.
  const settings = [
    import.meta.resolve("babel-plugin-react-compiler"),
    import.meta.resolve("@rolldown/plugin-babel"),
    await NodeFSP.readFile(NodePath.join(webRoot, "vite.config.ts"), "utf8"),
  ].join("\0");
  transform.handler = async function (this: unknown, ...args) {
    const [code, id] = args as [string, string];
    const key = NodeCrypto.hash("sha256", [settings, id, code].join("\0"));
    const file = NodePath.join(directory, `${key}.json`);
    try {
      return JSON.parse(await NodeFSP.readFile(file, "utf8")) ?? undefined;
    } catch {
      const result = await handler.apply(this, args);
      const partial = `${file}.${process.pid}`;
      await NodeFSP.writeFile(partial, JSON.stringify(result ?? null));
      await NodeFSP.rename(partial, file);
      return result;
    }
  };
  return plugin;
}

/**
 * A sandbox runs beside a dev server of the same checkout, so it needs its own dependency
 * cache. It starts as a copy of the one worktree setup warmed, when there is one.
 */
export function sandboxCacheDir(): string {
  const directory = NodePath.join(webRoot, "node_modules/.vite-qa");
  const warmed = NodePath.join(webRoot, "node_modules/.vite");
  if (!NodeFS.existsSync(directory) && NodeFS.existsSync(warmed)) {
    NodeFS.cpSync(warmed, directory, { recursive: true });
  }
  return directory;
}
