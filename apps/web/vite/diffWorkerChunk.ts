import type { Plugin } from "vite-plus";

// Every diff worker starts with Highlights. Loading its tokenizer through a
// second dynamic import makes all the workers wait for two more requests each.
const diffWorkerChunk = {
  name: "worker",
  test: /[\\/]@pierre[\\/]diffs[\\/]dist[\\/]worker[\\/](?:worker|highlights-[^\\/]+)\.js$/,
};

// Vite lists the worker itself in the app manifest, but skips the chunks it
// imports. The server can only mark files in that manifest immutable. Without
// this, each worker revalidates the same runtime in turn, even on first open.
export function workerBuild() {
  const imports = new Map<string, readonly string[]>();
  const manifest: Plugin = {
    name: "sshcode:worker-manifest",
    generateBundle(_, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const assets = output.viteMetadata?.importedAssets;
        if (!assets) continue;
        for (const asset of assets) {
          for (const dependency of imports.get(asset) ?? []) assets.add(dependency);
        }
      }
    },
  };
  return {
    manifest,
    worker: {
      format: "es" as const,
      rolldownOptions: { output: { codeSplitting: { groups: [diffWorkerChunk] } } },
      plugins: (): Plugin[] => [
        {
          name: "sshcode:worker-imports",
          generateBundle(_, bundle) {
            for (const chunk of Object.values(bundle)) {
              if (chunk.type === "chunk" && chunk.isEntry)
                imports.set(chunk.fileName, chunk.imports);
            }
          },
        },
      ],
    },
  };
}
