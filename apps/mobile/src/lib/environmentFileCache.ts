import type { AssetResource } from "@t3tools/contracts";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { Directory, File } from "expo-file-system";

import { environmentFetch } from "./environmentFetch";

const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const SIGNED_ASSET_PATH = /^\/api\/assets\/[^/]+\/(.+)$/;
const CACHE_DIRECTORY = /^[a-f0-9]{64}$/;
const STRONG_ETAG = /^"[^"]*"$/;

export function environmentFileIdentity(
  resource: AssetResource | null | undefined,
): string | undefined {
  // Signed asset filenames are decorative. The resource identifies the bytes.
  return resource ? JSON.stringify(resource) : undefined;
}

function remove(file: File) {
  if (file.exists) file.delete();
}

type DownloadOptions = {
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((fraction: number) => void) | undefined;
};

function assertNotAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw signal.reason ?? new Error("Download cancelled.");
}

function readLength(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : undefined;
}

function validRemainingRange(value: string | null, offset: number): number | undefined {
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? "");
  if (!parts || Number(parts[1]) !== offset) return undefined;
  const end = Number(parts[2]);
  const total = Number(parts[3]);
  return Number.isSafeInteger(total) && total > offset && end === total - 1 ? total : undefined;
}

/** Cache entries are published by rename after the entire response is on disk. */
export function createEnvironmentFileCache(
  request: typeof globalThis.fetch,
  maxBytes = MAX_CACHE_BYTES,
) {
  const jobs = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly result: Promise<string>;
      subscribers: number;
    }
  >();
  const accessed = new Map<string, number>();
  let accessOrder = 0;

  async function load(
    uri: string,
    identity?: string,
    options: DownloadOptions = {},
  ): Promise<string> {
    const target = pseudoOriginTarget(uri);
    if (!target?.secure || target.label === null) throw new Error("Invalid encrypted file URL.");
    assertNotAborted(options.signal);
    const url = new URL(uri);
    const signed = SIGNED_ASSET_PATH.exec(url.pathname);
    url.searchParams.delete("token");
    if (signed && identity === undefined)
      throw new Error("The encrypted file needs an asset identity.");
    const [{ Directory, File, FileMode, Paths }, { CryptoDigestAlgorithm, digestStringAsync }] =
      await Promise.all([import("expo-file-system"), import("expo-crypto")]);
    const key = await digestStringAsync(
      CryptoDigestAlgorithm.SHA256,
      JSON.stringify([url.origin, signed ? signed[1] : url.pathname, url.search, identity]),
    );
    assertNotAborted(options.signal);
    const root = new Directory(Paths.cache, "e2e-files");
    const directory = new Directory(root, key);
    const extension = /\.[a-z0-9]{1,16}$/i.exec(url.pathname)?.[0] ?? "";
    const file = new File(directory, `file${extension}`);
    const partial = new File(directory, "partial");
    const validator = new File(directory, "etag");
    const used = new File(directory, "used");
    const touch = () => {
      accessed.set(key, ++accessOrder);
      if (!used.exists) used.create();
      used.writeSync("");
    };
    const trim = () => {
      const entries = root.list().flatMap((entry: File | Directory) => {
        if (!(entry instanceof Directory) || !CACHE_DIRECTORY.test(entry.name)) return [];
        const files = entry.list();
        return [
          {
            entry,
            size: files.reduce(
              (total, file) => total + (file instanceof File ? Number(file.size) : 0),
              0,
            ),
            priorUse: Number(new File(entry, "used").modificationTime ?? 0),
            use: accessed.get(entry.name) ?? 0,
          },
        ];
      });
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      entries.sort((a, b) => a.use - b.use || a.priorUse - b.priorUse);
      for (const entry of entries) {
        if (total <= maxBytes) break;
        if (entry.entry.name === key || jobs.has(entry.entry.name)) continue;
        entry.entry.delete();
        accessed.delete(entry.entry.name);
        total -= entry.size;
      }
    };
    if (file.exists) {
      touch();
      return file.uri + url.hash;
    }

    let job = jobs.get(key);
    if (job?.controller.signal.aborted) {
      await job.result.catch(() => undefined);
      return load(uri, identity, options);
    }
    if (!job) {
      const controller = new AbortController();
      const signal = controller.signal;
      const result = (async () => {
        directory.create({ idempotent: true, intermediates: true });
        touch();
        let offset = partial.exists ? Number(partial.size) : 0;
        let etag = offset > 0 && validator.exists ? await validator.text() : null;
        if (etag === null || !STRONG_ETAG.test(etag)) {
          remove(partial);
          remove(validator);
          offset = 0;
          etag = null;
        }
        let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
        let finished = false;
        try {
          const response = await request(uri, {
            signal,
            ...(etag === null ? {} : { headers: { Range: `bytes=${offset}-`, "If-Range": etag } }),
          });
          reader = response.body?.getReader();
          const responseEtag = response.headers.get("etag");
          let total: number | undefined;
          if (response.status === 206 && etag !== null && responseEtag === etag) {
            total = validRemainingRange(response.headers.get("content-range"), offset);
          }
          if (response.status === 206 && total === undefined) {
            remove(partial);
            remove(validator);
            throw new Error("The encrypted file returned an invalid range.");
          }
          if (response.status === 200) {
            remove(partial);
            remove(validator);
            offset = 0;
            if (responseEtag !== null && STRONG_ETAG.test(responseEtag)) {
              validator.create();
              validator.writeSync(responseEtag);
            }
            total = readLength(response.headers.get("content-length"));
          } else if (response.status !== 206) {
            if (response.status === 416) {
              remove(partial);
              remove(validator);
            }
            throw new Error(`Encrypted file request failed (${response.status}).`);
          }
          if (!reader) throw new Error("The encrypted file response has no readable body.");
          if (total !== undefined && total > maxBytes)
            throw new Error("The file is too large for the cache.");
          if (!partial.exists) partial.create();
          const handle = partial.open(FileMode.Append);
          try {
            for (;;) {
              assertNotAborted(signal);
              const chunk = await reader.read();
              if (chunk.done) {
                finished = true;
                break;
              }
              offset += chunk.value.byteLength;
              if (offset > (total ?? maxBytes)) {
                remove(validator);
                throw new Error("The encrypted file exceeded its expected size.");
              }
              await handle.writeBytes(chunk.value);
              if (total && !options.signal?.aborted) options.onProgress?.(offset / total);
            }
          } finally {
            await handle.close();
          }
          assertNotAborted(signal);
          if (total !== undefined && offset !== total)
            throw new Error("The encrypted file ended before its expected size.");
          await partial.move(file);
          remove(validator);
          touch();
          return file.uri;
        } catch (error) {
          if (!validator.exists) remove(partial);
          if (!file.exists && !partial.exists) {
            directory.delete();
            accessed.delete(key);
          }
          throw error;
        } finally {
          try {
            if (!finished) await reader?.cancel().catch(() => undefined);
          } finally {
            reader?.releaseLock();
            trim();
          }
        }
      })().finally(() => jobs.delete(key));
      job = { controller, result, subscribers: 0 };
      jobs.set(key, job);
    }
    const { result: downloaded } = job;
    job.subscribers++;
    const signal = options.signal;
    let detach = () => {};
    try {
      const result =
        signal === undefined
          ? await downloaded
          : await new Promise<string>((resolve, reject) => {
              const abort = () => reject(signal.reason ?? new Error("Download cancelled."));
              detach = () => signal.removeEventListener("abort", abort);
              signal.addEventListener("abort", abort, { once: true });
              void downloaded.then(resolve, reject);
              if (signal.aborted) abort();
            });
      return result + url.hash;
    } finally {
      detach();
      if (--job.subscribers === 0 && jobs.get(key) === job) job.controller.abort();
    }
  }
  return { load };
}

const cache = createEnvironmentFileCache(environmentFetch);

/** Resolves encrypted URLs to local files. Other URLs retain their existing transport. */
export function loadEnvironmentFile(uri: string, identity?: string, options?: DownloadOptions) {
  return pseudoOriginTarget(uri) === null
    ? Promise.resolve(uri)
    : cache.load(uri, identity, options);
}

export async function downloadEnvironmentFile(
  uri: string,
  destination: File,
  identity?: string,
  options?: DownloadOptions,
): Promise<void> {
  const { File } = await import("expo-file-system");
  if (pseudoOriginTarget(uri) !== null) {
    const local = await loadEnvironmentFile(uri, identity, options);
    assertNotAborted(options?.signal);
    const fileUri = new URL(local);
    fileUri.hash = "";
    await new File(fileUri.href).copy(destination);
    return;
  }
  const report = options?.onProgress;
  // oxlint-disable-next-line t3code/no-plaintext-environment-io -- Plain connections retain Expo's native downloader after the encrypted-origin check above.
  await File.downloadFileAsync(uri, destination, {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(report
      ? {
          onProgress: ({ bytesWritten, totalBytes }) => {
            if (Number(totalBytes) > 0)
              report(Math.min(1, Number(bytesWritten) / Number(totalBytes)));
          },
        }
      : {}),
  });
}
