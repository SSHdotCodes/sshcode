// @effect-diagnostics nodeBuiltinImport:off - Vite config code; runs before any Effect runtime exists.
// What the dev server does differently in a QA sandbox, so that starting one again is quick.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";

const webRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));

const workerFile = NodePath.join(webRoot, "vite/webCompiler.ts");

/** Only a cold cache needs the extra compilers. Let them go once startup goes quiet. */
function startCompilers() {
  const workers: {
    worker: NodeWorkerThreads.Worker;
    pending: Map<number, (result: unknown) => void>;
  }[] = [];
  let index = 0;
  let idle: NodeJS.Timeout | undefined;
  let finished = false;
  const retire = () => {
    finished = true;
    for (const { worker } of workers.splice(0)) void worker.terminate();
  };
  function start() {
    const worker = new NodeWorkerThreads.Worker(workerFile, { workerData: "qa-react-compiler" });
    const pending = new Map<number, (result: unknown) => void>();
    worker.on("message", (reply: { index: number; result?: unknown }) => {
      pending.get(reply.index)?.(reply.result);
      pending.delete(reply.index);
      if (pending.size === 0) worker.unref();
      if (workers.every((slot) => slot.pending.size === 0))
        idle = setTimeout(retire, 5_000).unref();
    });
    worker.on("error", retire);
    worker.on("exit", () => {
      retire();
      // An interrupted worker hands every unfinished module back to Vite.
      for (const resolve of pending.values()) resolve(undefined);
      pending.clear();
    });
    const slot = { worker, pending };
    workers.push(slot);
    return slot;
  }
  return (code: string, id: string) => {
    if (finished) return;
    clearTimeout(idle);
    return new Promise<unknown>((resolve) => {
      try {
        let slot = workers[0];
        for (const candidate of workers)
          if (!slot || candidate.pending.size < slot.pending.size) slot = candidate;
        if (!slot || (workers.length < 2 && slot.pending.size > 0)) slot = start();
        slot.pending.set(++index, resolve);
        slot.worker.ref();
        slot.worker.postMessage({ index, code, id }, []);
      } catch {
        retire();
        resolve(undefined);
      }
    });
  };
}

/**
 * Keeps the React Compiler's output on disk. The compiler is most of a sandbox's start time
 * and several GB of its memory, and a later start of the same checkout would redo it on
 * identical files. An entry is found by the file's path and content, the compiler's version
 * and the Vite config that holds its options.
 */
export async function keepCompilerOutput<T extends { transform?: unknown }>(
  compiler: Promise<T>,
  directory = NodePath.join(webRoot, "node_modules/.cache/t3-qa-compiler"),
): Promise<T> {
  const plugin = await compiler;
  const transform = plugin.transform as { handler: (...args: Array<unknown>) => Promise<unknown> };
  const { handler } = transform;
  const compile = startCompilers();
  await NodeFSP.mkdir(directory, { recursive: true });
  // pnpm's resolved paths carry the versions.
  const settings = [
    import.meta.resolve("babel-plugin-react-compiler"),
    import.meta.resolve("@rolldown/plugin-babel"),
    import.meta.resolve("@vitejs/plugin-react"),
    await NodeFSP.readFile(workerFile, "utf8"),
    await NodeFSP.readFile(NodePath.join(webRoot, "vite.config.ts"), "utf8"),
  ].join("\0");
  transform.handler = async function (this: unknown, ...args) {
    const [code, id] = args as [string, string];
    const key = NodeCrypto.hash("sha256", [settings, id, code].join("\0"));
    const file = NodePath.join(directory, `${key}.json`);
    try {
      return JSON.parse(await NodeFSP.readFile(file, "utf8")) ?? undefined;
    } catch {
      const result = (await compile(code, id)) ?? (await handler.apply(this, args));
      const partial = `${file}.${NodeCrypto.randomUUID()}`;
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
