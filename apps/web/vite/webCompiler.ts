// @effect-diagnostics nodeBuiltinImport:off - Vite config and cold-start QA compilation.
import * as NodeWorkerThreads from "node:worker_threads";
import babel from "@rolldown/plugin-babel";
import { reactCompilerPreset } from "@vitejs/plugin-react";

export function webCompiler(): ReturnType<typeof babel> {
  return babel({
    // Package files outside apps/web also need TypeScript and JSX parsing.
    parserOpts: { plugins: ["typescript", "jsx"] },
    presets: [reactCompilerPreset()],
  });
}

interface Job {
  readonly index: number;
  readonly code: string;
  readonly id: string;
}

const { parentPort, workerData } = NodeWorkerThreads;
if (parentPort && workerData === "qa-react-compiler") {
  const port = parentPort;
  const plugin = await webCompiler();
  // The Vite process has already applied the client and file filters. Initialize
  // the same transform here the way standalone Rolldown does.
  const { outputOptions, transform } = plugin as {
    outputOptions: (options: object) => unknown;
    transform: { handler: (code: string, id: string, meta: object) => unknown };
  };
  outputOptions.call({ meta: {} }, {});
  port.on("message", async ({ index, code, id }: Job) => {
    try {
      const result = await transform.handler.call(
        {
          error(error: unknown) {
            throw error;
          },
        },
        code,
        id,
        {},
      );
      port.postMessage({ index, result });
    } catch {
      // Vite re-runs this file in its own context to show the original diagnostic.
      port.postMessage({ index });
    }
  });
}
