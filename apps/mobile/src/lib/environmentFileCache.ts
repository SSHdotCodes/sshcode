import type { AssetResource } from "@t3tools/contracts";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { Directory, File } from "expo-file-system";

import { environmentFetch } from "./environmentFetch";

const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const SIGNED_ASSET_PATH = /^\/api\/assets\/[^/]+\/(.+)$/;
const CACHE_DIRECTORY = /^[a-f0-9]{64}$/;
const STRONG_ETAG = /^"[^"]*"$/;

type FileSystemModule = typeof import("expo-file-system");
type CryptoModule = typeof import("expo-crypto");
let cachedNativeModules: Promise<readonly [FileSystemModule, CryptoModule]> | undefined;
function loadNativeModules(): Promise<readonly [FileSystemModule, CryptoModule]> {
  return (cachedNativeModules ??= Promise.all([import("expo-file-system"), import("expo-crypto")]));
}

function canonicalCacheInput(
  uri: string,
  identity: string | undefined,
): { readonly input: string; readonly url: URL } | null {
  const target = pseudoOriginTarget(uri);
  if (!target?.secure || target.label === null) return null;
  const url = new URL(uri);
  const signed = SIGNED_ASSET_PATH.exec(url.pathname);
  url.searchParams.delete("token");
  if (signed && identity === undefined) return null;
  return {
    url,
    input: JSON.stringify([url.origin, signed ? signed[1] : url.pathname, url.search, identity]),
  };
}

export function environmentFileIdentity(
  resource: AssetResource | null | undefined,
): string | undefined {
  // Signed asset filenames are decorative. The resource identifies the bytes.
  return resource ? JSON.stringify(resource) : undefined;
}

function remove(file: File) {
  if (file.exists) file.delete();
}

export type FileProgress = (written: number, total: number | undefined) => void;

export class EnvironmentFileError extends Error {}

function tooLarge(size: number, limit: number, exact: boolean) {
  const mb = 1024 ** 2;
  const description = exact ? `${Math.ceil(size / mb)} MB` : `more than ${limit / mb} MB`;
  return new EnvironmentFileError(
    `This file is too large for the phone cache (${description}). The limit is ${limit / mb} MB.`,
  );
}

type DownloadOptions = {
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((fraction: number) => void) | undefined;
  readonly onBytes?: FileProgress | undefined;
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
      readonly subscribers: Set<FileProgress>;
      readonly progress: { written: number; total: number | undefined };
    }
  >();
  const accessed = new Map<string, number>();
  /** Files already found this session. iOS can empty the cache folder, so each hit is checked. */
  const resolvedByInput = new Map<
    string,
    { readonly key: string; readonly file: { readonly uri: string; readonly exists: boolean } }
  >();
  const inputByKey = new Map<string, string>();
  let accessOrder = 0;

  function rememberResolved(
    input: string,
    key: string,
    file: { readonly uri: string; readonly exists: boolean },
  ) {
    resolvedByInput.set(input, { key, file });
    inputByKey.set(key, input);
  }

  function forgetKey(key: string) {
    const input = inputByKey.get(key);
    if (input !== undefined) {
      resolvedByInput.delete(input);
      inputByKey.delete(key);
    }
  }

  function resolved(input: string): string | null {
    const hit = resolvedByInput.get(input);
    if (hit === undefined) return null;
    if (!hit.file.exists) {
      forgetKey(hit.key);
      return null;
    }
    accessed.set(hit.key, ++accessOrder);
    return hit.file.uri;
  }

  function peek(uri: string, identity?: string): string | null {
    const canonical = canonicalCacheInput(uri, identity);
    if (canonical === null) return null;
    const file = resolved(canonical.input);
    return file === null ? null : file + canonical.url.hash;
  }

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
    const cacheInput = JSON.stringify([
      url.origin,
      signed ? signed[1] : url.pathname,
      url.search,
      identity,
    ]);
    const memoryHit = resolved(cacheInput);
    if (memoryHit !== null) return memoryHit + url.hash;
    const [{ Directory, File, FileMode, Paths }, { CryptoDigestAlgorithm, digestStringAsync }] =
      await loadNativeModules();
    const key = await digestStringAsync(CryptoDigestAlgorithm.SHA256, cacheInput);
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
      if (!root.exists) return;
      try {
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
            },
          ];
        });
        let total = entries.reduce((sum, entry) => sum + entry.size, 0);
        if (total <= maxBytes) return;
        // The process-local access order is unique. Only older entries need a
        // filesystem timestamp, and only when there is actually something to evict.
        const candidates = entries.flatMap(({ entry, size }) => {
          const name = entry.name;
          if (name === key || jobs.has(name)) return [];
          const use = accessed.get(name) ?? 0;
          const priorUse = use === 0 ? Number(new File(entry, "used").modificationTime ?? 0) : 0;
          return [{ entry, size, name, use, priorUse }];
        });
        candidates.sort((a, b) => a.use - b.use || a.priorUse - b.priorUse);
        for (const { entry, name, size } of candidates) {
          if (total <= maxBytes) break;
          entry.delete();
          accessed.delete(name);
          forgetKey(name);
          total -= size;
        }
      } catch {
        // Eviction is best-effort; clear() may remove the root while a download unwinds.
      }
    };
    if (file.exists) {
      touch();
      rememberResolved(cacheInput, key, file);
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
      const subscribers = new Set<FileProgress>();
      const progress: { written: number; total: number | undefined } = {
        written: 0,
        total: undefined,
      };
      const report: FileProgress = (written, total) => {
        progress.written = written;
        progress.total = total;
        for (const subscriber of subscribers) subscriber(written, total);
      };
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
        const cancelRead = () => void reader?.cancel().catch(() => undefined);
        let finished = false;
        try {
          const response = await request(uri, {
            signal,
            ...(etag === null ? {} : { headers: { Range: `bytes=${offset}-`, "If-Range": etag } }),
          });
          reader = response.body?.getReader();
          signal.addEventListener("abort", cancelRead, { once: true });
          assertNotAborted(signal);
          const responseEtag = response.headers.get("etag");
          let total: number | undefined;
          if (response.status === 206 && etag !== null && responseEtag === etag) {
            total = validRemainingRange(response.headers.get("content-range"), offset);
          }
          if (response.status === 206 && total === undefined) {
            remove(partial);
            remove(validator);
            throw new EnvironmentFileError(
              "The server returned an invalid download range. Try again.",
            );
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
            throw new EnvironmentFileError(
              `The server refused the download (HTTP ${response.status}). Try opening the file again.`,
            );
          }
          if (total !== undefined && total > maxBytes) {
            remove(validator);
            throw tooLarge(total, maxBytes, true);
          }
          if (!reader) throw new EnvironmentFileError("The server returned no file data.");
          report(offset, total);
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
                if (total === undefined) throw tooLarge(offset, maxBytes, false);
                throw new EnvironmentFileError("The server sent more file data than expected.");
              }
              await handle.writeBytes(chunk.value);
              if (chunk.value.byteLength > 0) report(offset, total);
            }
          } finally {
            await handle.close();
          }
          assertNotAborted(signal);
          if (total !== undefined && offset !== total)
            throw new EnvironmentFileError(
              "Connection lost before the download finished. Reconnect and try again.",
            );
          await partial.move(file);
          remove(validator);
          touch();
          rememberResolved(cacheInput, key, file);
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
            signal.removeEventListener("abort", cancelRead);
            if (!finished) cancelRead();
          } finally {
            reader?.releaseLock();
            trim();
          }
        }
      })().finally(() => jobs.delete(key));
      job = { controller, result, subscribers, progress };
      jobs.set(key, job);
    }
    const { result: downloaded } = job;
    const signal = options.signal;
    const subscriber: FileProgress = (written, total) => {
      if (signal?.aborted) return;
      options.onBytes?.(written, total);
      if (total && written > 0) options.onProgress?.(written / total);
    };
    job.subscribers.add(subscriber);
    let detach = () => {};
    try {
      const { written, total } = job.progress;
      if (written || total !== undefined) subscriber(written, total);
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
      job.subscribers.delete(subscriber);
      if (job.subscribers.size === 0 && jobs.get(key) === job) job.controller.abort();
    }
  }
  async function clear(): Promise<void> {
    for (const job of jobs.values()) {
      job.controller.abort();
    }
    jobs.clear();
    accessed.clear();
    resolvedByInput.clear();
    inputByKey.clear();
    try {
      const [{ Directory, Paths }] = await loadNativeModules();
      const root = new Directory(Paths.cache, "e2e-files");
      if (root.exists) {
        root.delete();
      }
    } catch {
      // Cache removal is best-effort; callers never fail sign-out on missing sandbox paths.
    }
  }
  return { load, peek, clear };
}

const cache = createEnvironmentFileCache(environmentFetch);

/** Clears decrypted E2E file cache copies from device storage (e.g. on cloud sign-out). */
export function clearEncryptedFileCache(): Promise<void> {
  return cache.clear();
}

/** Synchronous hit check for encrypted URLs already resolved in this session. */
export function peekEnvironmentFile(uri: string, identity?: string): string | null {
  return pseudoOriginTarget(uri) === null ? uri : cache.peek(uri, identity);
}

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
