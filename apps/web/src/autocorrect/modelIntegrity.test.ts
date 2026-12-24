import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { describe, expect, it } from "vite-plus/test";

import { AUTOCORRECT_MODEL_CONFIG } from "./modelConfig.ts";
import {
  adoptUnpinnedModelFiles,
  createVerifyingFetch,
  hubFileUrl,
  type ModelFileStore,
  type PinnedModel,
} from "./modelIntegrity.ts";

const weights = new Uint8Array(200_000).map((_, index) => index % 251);
const tampered = weights.map((byte, index) => (index === 199_999 ? byte ^ 1 : byte));
const model: PinnedModel = {
  modelId: "acme/typo-model",
  revision: "0123456789abcdef0123456789abcdef01234567",
  files: { "onnx/model.onnx": bytesToHex(sha256(weights)) },
};
const pinnedUrl = hubFileUrl(model.modelId, model.revision, "onnx/model.onnx");
const mainUrl = hubFileUrl(model.modelId, "main", "onnx/model.onnx");

/** A response that arrives in several chunks, as a large download does. */
function chunked(bytes: Uint8Array, status = 200): Response {
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, (offset += 64_000)));
      },
    }),
    { status, headers: { "content-type": "application/octet-stream" } },
  );
}

function inputUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function serving(files: Record<string, () => Response>): typeof fetch {
  return async (input) => files[inputUrl(input)]?.() ?? new Response("missing", { status: 404 });
}

function memoryStore(entries: Record<string, Uint8Array>): ModelFileStore & {
  readonly keys: () => ReadonlyArray<string>;
  readonly bytes: (key: string) => Uint8Array | undefined;
} {
  const files = new Map(Object.entries(entries));
  return {
    match: async (key) => {
      const bytes = files.get(key);
      return bytes === undefined ? undefined : chunked(bytes);
    },
    put: async (key, response) => {
      files.set(key, new Uint8Array(await response.arrayBuffer()));
    },
    delete: async (key) => files.delete(key),
    keys: () => Array.from(files.keys()),
    bytes: (key) => files.get(key),
  };
}

describe("the pinned autocorrect model", () => {
  it("names one commit and a digest for every file the q4 model loads", () => {
    expect(AUTOCORRECT_MODEL_CONFIG.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(AUTOCORRECT_MODEL_CONFIG.files)).toEqual(
      expect.arrayContaining([
        "config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        `onnx/model_${AUTOCORRECT_MODEL_CONFIG.dtype}.onnx`,
        `onnx/model_${AUTOCORRECT_MODEL_CONFIG.dtype}.onnx_data`,
      ]),
    );
    for (const digest of Object.values(AUTOCORRECT_MODEL_CONFIG.files))
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("createVerifyingFetch", () => {
  it("hands over a pinned file whose bytes match", async () => {
    const verifying = createVerifyingFetch(model, serving({ [pinnedUrl]: () => chunked(weights) }));
    const response = await verifying(pinnedUrl);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(weights);
  });

  it("fails a pinned file whose bytes were changed, before the loader can use them", async () => {
    const verifying = createVerifyingFetch(
      model,
      serving({ [pinnedUrl]: () => chunked(tampered) }),
    );
    await expect((await verifying(pinnedUrl)).arrayBuffer()).rejects.toThrow("SHA-256");
    // A body the browser could not stream is checked whole.
    const whole = createVerifyingFetch(model, async () => {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, "arrayBuffer", { value: async () => tampered.buffer });
      return response;
    });
    await expect(whole(pinnedUrl)).rejects.toThrow("SHA-256");
  });

  it("treats hub files outside the pin as missing, without asking the hub", async () => {
    const otherFile = hubFileUrl(model.modelId, model.revision, "onnx/model_fp16.onnx");
    const otherRepo = hubFileUrl("acme/other", model.revision, "onnx/model.onnx");
    const asked: string[] = [];
    const verifying = createVerifyingFetch(model, async (input) => {
      asked.push(String(input));
      return chunked(weights);
    });
    for (const url of [mainUrl, otherFile, otherRepo, `${pinnedUrl}/../constructor`])
      expect((await verifying(url)).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("answers the loader's existence probe from the pin, never from the branch", async () => {
    const asked: string[] = [];
    const verifying = createVerifyingFetch(model, async (input) => {
      asked.push(String(input));
      return chunked(weights);
    });
    const probe = { headers: new Headers({ Range: "bytes=0-0" }) };
    expect((await verifying(mainUrl, probe)).status).toBe(206);
    expect((await verifying(pinnedUrl, probe)).status).toBe(206);
    expect(
      (await verifying(hubFileUrl(model.modelId, "main", "preprocessor_config.json"), probe))
        .status,
    ).toBe(404);
    expect(asked).toEqual([]);
  });

  it("passes the hub's own errors and other hosts through unchanged", async () => {
    const unavailable = new Response("try later", { status: 503 });
    const runtime = chunked(tampered);
    const runtimeUrl = "https://app.example/autocorrect/ort/ort-wasm-simd-threaded.wasm";
    const verifying = createVerifyingFetch(model, async (input) =>
      String(input) === runtimeUrl ? runtime : unavailable,
    );
    expect(await verifying(pinnedUrl)).toBe(unavailable);
    expect(await verifying(new URL(runtimeUrl))).toBe(runtime);
  });

  it("enforces the pin, SHA-256 check, and existence probe on URL and Request inputs", async () => {
    const asked: string[] = [];
    const runtime = chunked(tampered);
    const runtimeUrl = "https://app.example/autocorrect/ort/ort-wasm-simd-threaded.wasm";
    const verifying = createVerifyingFetch(model, async (input) => {
      const url = inputUrl(input);
      asked.push(url);
      if (url === runtimeUrl) return runtime;
      return chunked(weights);
    });
    const verifyingTampered = createVerifyingFetch(
      model,
      serving({ [pinnedUrl]: () => chunked(tampered) }),
    );
    // Unpinned branch or other file via Request or URL returns 404 without asking the hub.
    const otherFile = hubFileUrl(model.modelId, model.revision, "onnx/model_fp16.onnx");
    expect((await verifying(new Request(mainUrl))).status).toBe(404);
    expect((await verifying(new Request(otherFile))).status).toBe(404);
    expect((await verifying(new URL(mainUrl))).status).toBe(404);
    // Range probe carried on Request.headers is answered from the pin table without asking the hub.
    expect(
      (await verifying(new Request(mainUrl, { headers: { Range: "bytes=0-0" } }))).status,
    ).toBe(206);
    expect(
      (await verifying(new Request(otherFile, { headers: { Range: "bytes=0-0" } }))).status,
    ).toBe(404);
    // An explicit init.headers replaces Request.headers per Fetch spec, so Range is no longer set.
    expect(
      (await verifying(new Request(mainUrl, { headers: { Range: "bytes=0-0" } }), { headers: {} }))
        .status,
    ).toBe(404);
    expect(asked).toEqual([]);

    // Pinned Request with matching bytes passes; tampered Request or URL fails SHA-256.
    const verifiedResponse = await verifying(new Request(pinnedUrl));
    expect(new Uint8Array(await verifiedResponse.arrayBuffer())).toEqual(weights);
    await expect((await verifyingTampered(new Request(pinnedUrl))).arrayBuffer()).rejects.toThrow(
      "SHA-256",
    );
    await expect((await verifyingTampered(new URL(pinnedUrl))).arrayBuffer()).rejects.toThrow(
      "SHA-256",
    );

    // Non-hub Request passes through unchanged.
    expect(await verifying(new Request(runtimeUrl))).toBe(runtime);
  });
});

describe("adoptUnpinnedModelFiles", () => {
  it("moves a matching file cached from the branch to the pinned address", async () => {
    const store = memoryStore({ [mainUrl]: weights, "https://elsewhere.example/x": tampered });
    await adoptUnpinnedModelFiles(model, store);
    expect(store.keys()).toEqual(["https://elsewhere.example/x", pinnedUrl]);
    expect(store.bytes(pinnedUrl)).toEqual(weights);
  });

  it("drops a branch copy that does not match instead of adopting it", async () => {
    const store = memoryStore({ [mainUrl]: tampered });
    await adoptUnpinnedModelFiles(model, store);
    expect(store.keys()).toEqual([]);
  });

  it("keeps a file already pinned and still removes the branch copy", async () => {
    const store = memoryStore({ [pinnedUrl]: weights, [mainUrl]: tampered });
    await adoptUnpinnedModelFiles(model, store);
    expect(store.keys()).toEqual([pinnedUrl]);
    expect(store.bytes(pinnedUrl)).toEqual(weights);
  });

  it("leaves loading to a fresh download when the cache cannot be read", async () => {
    const broken: ModelFileStore = {
      match: () => Promise.reject(new Error("cache unavailable")),
      put: () => Promise.reject(new Error("cache unavailable")),
      delete: () => Promise.reject(new Error("cache unavailable")),
    };
    await expect(adoptUnpinnedModelFiles(model, broken)).resolves.toBeUndefined();
  });
});
