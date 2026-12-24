import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

/**
 * Keeps the autocorrect model to known bytes. The model loader has no digest check of its own,
 * so its downloads go through `createVerifyingFetch`, which hands a file over only when it is one
 * of the pinned commit's files and matches that file's SHA-256.
 */

export interface PinnedModel {
  readonly modelId: string;
  /** A commit id of the model's Hugging Face repo, never a branch name. */
  readonly revision: string;
  /** Lowercase hex SHA-256 of each file the loader may read, by its path in the repo. */
  readonly files: Readonly<Record<string, string>>;
}

const HUB_ORIGIN = "https://huggingface.co";

/** Where the loader downloads `file` from, which is also its key in the browser's cache. */
export function hubFileUrl(modelId: string, revision: string, file: string): string {
  return `${HUB_ORIGIN}/${modelId}/resolve/${encodeURIComponent(revision)}/${file}`;
}

/** The repo file a hub address names, whatever its revision; null for another repo's. */
function repoFile(model: PinnedModel, url: string): { revision: string; file: string } | null {
  const prefix = `${HUB_ORIGIN}/${model.modelId}/resolve/`;
  const slash = url.indexOf("/", prefix.length);
  if (!url.startsWith(prefix) || slash < 0) return null;
  return { revision: url.slice(prefix.length, slash), file: url.slice(slash + 1) };
}

/** Hashes a body chunk by chunk, so a ~230 MB file is never held twice. */
async function sha256OfBody(response: Response): Promise<string> {
  if (response.body === null)
    return bytesToHex(sha256(new Uint8Array(await response.arrayBuffer())));
  const hasher = sha256.create();
  const reader = response.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return bytesToHex(hasher.digest());
    hasher.update(chunk.value);
  }
}

/** The same response, whose body fails at its end unless the bytes hash to `expected`. */
async function verified(response: Response, expected: string, url: string): Promise<Response> {
  const mismatch = () => new Error(`Autocorrect model file failed its SHA-256 check: ${url}`);
  const init = { status: 200, statusText: response.statusText, headers: response.headers };
  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytesToHex(sha256(bytes)) !== expected) throw mismatch();
    return new Response(bytes, init);
  }
  const hasher = sha256.create();
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (!chunk.done) {
        hasher.update(chunk.value);
        controller.enqueue(chunk.value);
      } else if (bytesToHex(hasher.digest()) === expected) controller.close();
      else controller.error(mismatch());
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, init);
}

/** The loader's fetch hook: it names files by address and reads the response. */
export type ModelFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function requestUrl(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

function hasRangeHeader(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (init?.headers !== undefined) return new Headers(init.headers).has("range");
  if (typeof input === "string" || input instanceof URL) return false;
  return input.headers.has("range");
}

/**
 * A `fetch` for the model loader, which makes the pin the only source of truth about the hub:
 *
 * - A pinned file at the pinned commit is downloaded and handed over only if its bytes match.
 * - Any other hub file does not exist (404), without asking the hub. That covers optional files
 *   the repo lacks and anything on a branch.
 * - The loader's "does this file exist" probe (a ranged request, which it sends to `main`
 *   whatever revision was asked for) is answered from the pin table, so nothing is ever requested
 *   from a branch and a cached model still loads offline.
 *
 * Requests to other hosts pass through unchanged.
 */
export function createVerifyingFetch(model: PinnedModel, baseFetch: ModelFetch): ModelFetch {
  return async (input, init) => {
    const url = requestUrl(input);
    if (!url.startsWith(`${HUB_ORIGIN}/`)) return baseFetch(input, init);
    const named = repoFile(model, url);
    const expected =
      named !== null && Object.hasOwn(model.files, named.file)
        ? model.files[named.file]
        : undefined;
    if (hasRangeHeader(input, init))
      return new Response(null, { status: expected === undefined ? 404 : 206 });
    if (expected === undefined || named?.revision !== model.revision)
      return new Response(null, { status: 404 });
    const response = await baseFetch(input, init);
    // The loader reads a body only from a 200; an error status is its to report.
    return response.status === 200 ? verified(response, expected, url) : response;
  };
}

export interface ModelFileStore {
  readonly match: (key: string) => Promise<Response | undefined>;
  readonly put: (key: string, response: Response) => Promise<void>;
  readonly delete: (key: string) => Promise<unknown>;
}

/**
 * Builds before the pin cached the model under the repo's `main` address. Moves each cached file
 * that matches its pinned SHA-256 to the pinned address, so the pin costs nobody a second
 * ~230 MB download, and removes the old copy either way.
 */
export async function adoptUnpinnedModelFiles(
  model: PinnedModel,
  store: ModelFileStore,
): Promise<void> {
  for (const [file, expected] of Object.entries(model.files)) {
    const unpinned = hubFileUrl(model.modelId, "main", file);
    const pinned = hubFileUrl(model.modelId, model.revision, file);
    try {
      const cached = await store.match(unpinned);
      if (cached === undefined) continue;
      if ((await store.match(pinned)) === undefined && (await sha256OfBody(cached)) === expected) {
        const again = await store.match(unpinned);
        if (again !== undefined) await store.put(pinned, again);
      }
      await store.delete(unpinned);
    } catch {
      // A cache that cannot be read or written only costs a fresh, verified download.
    }
  }
}
