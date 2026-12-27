import { build, normalizePath } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { workerBuild } from "../vite/diffWorkerChunk";

it("serves the diff worker and its static imports as cacheable build assets", async () => {
  const { manifest, worker } = workerBuild();
  const entry = `${normalizePath(import.meta.dirname)}/test-worker-entry.js`;
  const result = await build({
    configFile: false,
    logLevel: "silent",
    worker,
    plugins: [
      manifest,
      {
        name: "worker-fixture",
        resolveId: (id) => (id === "entry" ? entry : undefined),
        load: (id) =>
          id === entry
            ? 'import Worker from "@pierre/diffs/worker/worker.js?worker"; new Worker();'
            : undefined,
      },
    ],
    build: { write: false, manifest: true, rollupOptions: { input: "entry" } },
  });
  const assets = [result]
    .flat()
    .flatMap((built) => ("output" in built ? built.output : []))
    .flatMap((file) => (file.type === "asset" ? [file] : []));
  const files = assets.find((asset) => asset.fileName === ".vite/manifest.json");
  const listed = Object.values<{ assets?: string[] }>(JSON.parse(String(files?.source))).flatMap(
    (item) => item.assets ?? [],
  );
  const scripts = assets.map((asset) => asset.fileName).filter((name) => name.endsWith(".js"));
  expect(scripts.some((name) => name.includes("shiki-"))).toBe(true);
  expect(scripts.some((name) => name.includes("highlights-"))).toBe(false);
  for (const script of scripts.filter((name) => /\/(worker|rolldown-runtime)-/.test(name))) {
    expect(listed).toContain(script);
  }
});
