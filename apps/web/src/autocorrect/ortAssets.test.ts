// @effect-diagnostics nodeBuiltinImport:off - Builds a small bundle from an entry on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";
import { build } from "vite-plus";

import { autocorrectOrtAssetsPlugin } from "../../vite/autocorrectOrtAssets.ts";

const makeTempDir = useTempDirs();

it("ships each file of the autocorrect engine once", async () => {
  const root = makeTempDir("ort-assets-");
  const web = NodeModule.createRequire(
    NodeURL.fileURLToPath(new URL("../../package.json", import.meta.url)),
  );
  const engine = NodeModule.createRequire(
    NodeFS.realpathSync(web.resolve("@huggingface/transformers")),
  ).resolve("onnxruntime-web");
  NodeFS.symlinkSync(
    NodePath.resolve(NodePath.dirname(engine), "../.."),
    NodePath.join(root, "node_modules"),
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "entry.js"),
    `import { env } from "onnxruntime-web/webgpu"; console.log(env);`,
  );
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root,
    plugins: [autocorrectOrtAssetsPlugin()],
    build: { write: false, rollupOptions: { input: NodePath.join(root, "entry.js") } },
  });
  const files = [result].flat().flatMap((built) => ("output" in built ? built.output : []));
  expect(files.map((file) => file.fileName).filter((name) => name.endsWith(".wasm"))).toEqual([
    "autocorrect/ort/ort-wasm-simd-threaded.asyncify.wasm",
    "autocorrect/ort/ort-wasm-simd-threaded.wasm",
  ]);
});
