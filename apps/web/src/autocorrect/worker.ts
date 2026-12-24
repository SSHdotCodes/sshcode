import { env } from "@huggingface/transformers";

import {
  AUTOCORRECT_ORT_WASM_DIR,
  type AutocorrectWorkerRequest,
  type AutocorrectWorkerResponse,
} from "./modelConfig.ts";
import { releasingLargeReads } from "./modelBuffers.ts";
import { browserCacheWorks, createIndexedDbModelCache } from "./modelCache.ts";
import {
  adoptUnpinnedModelFiles,
  createVerifyingFetch,
  type ModelFetch,
  type ModelFileStore,
  type PinnedModel,
} from "./modelIntegrity.ts";
import {
  loadTransformersAutocorrectScorer,
  type LoadedTransformersScorer,
} from "./transformersScorer.ts";

interface WorkerScopeLike {
  readonly crossOriginIsolated?: boolean;
  readonly isSecureContext?: boolean;
  postMessage(message: AutocorrectWorkerResponse): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<AutocorrectWorkerRequest>) => void,
  ): void;
}

const workerScope = globalThis as unknown as WorkerScopeLike;

let loadedScorer: LoadedTransformersScorer | null = null;
let initPromise: Promise<void> | null = null;
const pendingControllers = new Map<number, AbortController>();

function post(message: AutocorrectWorkerResponse): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage does not accept a targetOrigin string.
  workerScope.postMessage(message);
}

function configureSelfHostedOnnxRuntime(origin: string, hasWebGpu: boolean): void {
  // Fetch model weights from Hugging Face Hub and cache them in browser Cache API,
  // while keeping all ONNX Runtime JS/WASM assets strictly self-hosted ('self' CSP).
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  // Critical for strict CSP (`script-src 'self' 'wasm-unsafe-eval'`): disabling the
  // WASM cache avoids rewriting the self-hosted `.mjs` factory into a `blob:` URL.
  env.useWasmCache = false;

  const ortPrefix = new URL(AUTOCORRECT_ORT_WASM_DIR, origin).href;
  // Only load the asyncify WASM build when WebGPU/JSEP is available; pure WASM contexts
  // (such as non-HTTPS phone WebViews or older Safari) run faster on the plain SIMD build.
  const wasmSuffix = hasWebGpu ? ".asyncify" : "";

  const wasmEnv = env.backends.onnx.wasm;
  if (wasmEnv) {
    wasmEnv.wasmPaths = {
      mjs: `${ortPrefix}ort-wasm-simd-threaded${wasmSuffix}.mjs`,
      wasm: `${ortPrefix}ort-wasm-simd-threaded${wasmSuffix}.wasm`,
    };
    wasmEnv.proxy = false;
    if (!workerScope.crossOriginIsolated) {
      wasmEnv.numThreads = 1;
    }
  }
}

/** Picks where model files are kept, and returns that store when there is one. */
async function configureModelCache(): Promise<ModelFileStore | null> {
  if (await browserCacheWorks()) return caches.open(env.cacheKey);
  if (typeof indexedDB === "undefined") return null;
  const store = createIndexedDbModelCache(indexedDB);
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = store;
  return store;
}

async function handleInit(
  origin: string,
  model: PinnedModel,
  dtype: Extract<AutocorrectWorkerRequest, { type: "init" }>["dtype"],
): Promise<void> {
  const secureContext = Boolean(workerScope.isSecureContext);
  const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
  try {
    configureSelfHostedOnnxRuntime(origin, hasWebGpu);
    // Only files that match the pinned commit's digests reach the loader or its cache.
    // `@huggingface/transformers` declares `env.fetch` as `(string | URL)` even though it defaults to `globalThis.fetch`.
    env.fetch = createVerifyingFetch(model, env.fetch as ModelFetch);
    const store = await configureModelCache();
    loadedScorer = await releasingLargeReads(async () => {
      if (store) await adoptUnpinnedModelFiles(model, store);
      return loadTransformersAutocorrectScorer({
        modelId: model.modelId,
        revision: model.revision,
        dtype,
        device: "auto",
      });
    });
    post({
      type: "ready",
      device: loadedScorer.device,
      secureContext,
      hasWebGpu,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    post({ type: "init-error", message, secureContext, hasWebGpu });
  }
}

async function handleScore(id: number, texts: readonly string[]): Promise<void> {
  if (!loadedScorer) {
    post({ type: "score-error", id, message: "Autocorrect model is not loaded" });
    return;
  }

  const controller = new AbortController();
  pendingControllers.set(id, controller);
  try {
    const scores = await loadedScorer.scorer.logProbs(texts, controller.signal);
    if (!controller.signal.aborted) {
      post({ type: "result", id, scores });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      const message = error instanceof Error ? error.message : String(error);
      post({ type: "score-error", id, message });
    }
  } finally {
    pendingControllers.delete(id);
  }
}

workerScope.addEventListener("message", (event: MessageEvent<AutocorrectWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "init") {
    if (!initPromise) {
      initPromise = handleInit(
        msg.origin,
        { modelId: msg.modelId, revision: msg.revision, files: msg.files },
        msg.dtype,
      );
    }
    return;
  }

  if (msg.type === "cancel") {
    const controller = pendingControllers.get(msg.id);
    if (controller) {
      controller.abort();
      pendingControllers.delete(msg.id);
    }
    return;
  }

  if (msg.type === "score") {
    void handleScore(msg.id, msg.texts);
  }
});
