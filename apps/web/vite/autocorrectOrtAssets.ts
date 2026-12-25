// @effect-diagnostics nodeBuiltinImport:off - Vite plugin serves and emits self-hosted onnxruntime-web WASM assets outside an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { defaultClientConditions, type Plugin } from "vite-plus";

const ORT_ROUTE_PREFIX = "/autocorrect/ort/";
const ORT_EMIT_PREFIX = "autocorrect/ort/";

const ORT_SELF_HOSTED_FILES = [
  "ort-wasm-simd-threaded.asyncify.mjs",
  "ort-wasm-simd-threaded.asyncify.wasm",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
] as const;

function resolveOnnxRuntimeWebDistDir(): string {
  const webRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
  const webRequire = NodeModule.createRequire(NodePath.join(webRoot, "package.json"));
  const transformersEntry = webRequire.resolve("@huggingface/transformers");
  const transformersRealDir = NodePath.dirname(NodeFS.realpathSync(transformersEntry));
  const tfRequire = NodeModule.createRequire(NodePath.join(transformersRealDir, "package.json"));
  const ortEntry = tfRequire.resolve("onnxruntime-web");
  return NodePath.dirname(ortEntry);
}

function contentTypeFor(filename: string): string {
  if (filename.endsWith(".wasm")) return "application/wasm";
  if (filename.endsWith(".mjs") || filename.endsWith(".js")) {
    return "text/javascript; charset=utf-8";
  }
  return "application/octet-stream";
}

/**
 * Self-hosts the onnxruntime-web WASM/MJS runtime files under `/autocorrect/ort/` in both
 * Vite dev and production builds so Electron's strict CSP (`script-src 'self' 'wasm-unsafe-eval'`)
 * never needs CDN access and git stays free of large binary WASM blobs.
 */
export function autocorrectOrtAssetsPlugin(): Plugin {
  const allowedFiles = new Set<string>(ORT_SELF_HOSTED_FILES);
  let ortDistDir: string | null = null;

  const getOrtDistDir = (): string => {
    if (ortDistDir === null) {
      ortDistDir = resolveOnnxRuntimeWebDistDir();
    }
    return ortDistDir;
  };

  return {
    name: "t3code:autocorrect-ort-assets",
    // The runtime's default build names its .wasm itself, so Vite would ship a second copy of the
    // 27 MB file that nothing loads: the worker always points at the route above.
    config: () => ({
      environments: {
        client: {
          resolve: {
            conditions: ["onnxruntime-web-use-extern-wasm", ...defaultClientConditions],
          },
        },
      },
    }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "";
        const pathname = rawUrl.split("?")[0] ?? "";
        if (!pathname.startsWith(ORT_ROUTE_PREFIX)) {
          next();
          return;
        }

        const filename = pathname.slice(ORT_ROUTE_PREFIX.length);
        if (!allowedFiles.has(filename)) {
          next();
          return;
        }

        const filePath = NodePath.join(getOrtDistDir(), filename);
        if (!NodeFS.existsSync(filePath)) {
          next();
          return;
        }

        res.setHeader("Content-Type", contentTypeFor(filename));
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        NodeFS.createReadStream(filePath).pipe(res);
      });
    },
    generateBundle() {
      const distDir = getOrtDistDir();
      for (const filename of ORT_SELF_HOSTED_FILES) {
        const filePath = NodePath.join(distDir, filename);
        const source = NodeFS.readFileSync(filePath);
        this.emitFile({
          type: "asset",
          fileName: `${ORT_EMIT_PREFIX}${filename}`,
          source,
        });
      }
    },
  };
}
