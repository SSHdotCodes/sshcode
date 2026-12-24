/**
 * Keeps the downloaded model on this device between launches. The browser's
 * Cache API is used when it works; the desktop app's own scheme may not get
 * one, and without a cache the ~200 MB model would download on every launch,
 * so model files then go to IndexedDB instead.
 */

const DATABASE = "sshcode-autocorrect-models";
const STORE = "files";

export interface ModelFileCache {
  readonly match: (request: string | Request) => Promise<Response | undefined>;
  readonly put: (request: string | Request, response: Response) => Promise<void>;
  readonly delete: (request: string | Request) => Promise<boolean>;
}

function keyOf(request: string | Request): string {
  return typeof request === "string" ? request : request.url;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  const request = factory.open(DATABASE, 1);
  request.addEventListener("upgradeneeded", () => {
    request.result.createObjectStore(STORE);
  });
  return requestResult(request);
}

interface StoredFile {
  readonly body: Blob;
  readonly contentType: string | null;
}

export function createIndexedDbModelCache(factory: IDBFactory): ModelFileCache {
  let database: Promise<IDBDatabase> | null = null;
  const store = async (mode: IDBTransactionMode) => {
    database ??= openDatabase(factory).catch((error) => {
      database = null;
      throw error;
    });
    return (await database).transaction(STORE, mode).objectStore(STORE);
  };
  return {
    match: async (request) => {
      const stored = (await requestResult((await store("readonly")).get(keyOf(request)))) as
        | StoredFile
        | undefined;
      if (!stored) return undefined;
      return new Response(stored.body, {
        headers: {
          "content-length": String(stored.body.size),
          ...(stored.contentType ? { "content-type": stored.contentType } : {}),
        },
      });
    },
    put: async (request, response) => {
      const body = await response.blob();
      const file: StoredFile = { body, contentType: response.headers.get("content-type") };
      await requestResult((await store("readwrite")).put(file, keyOf(request)));
    },
    delete: async (request) => {
      await requestResult((await store("readwrite")).delete(keyOf(request)));
      return true;
    },
  };
}

/** Whether this context can write to the Cache API (custom app schemes may refuse). */
export async function browserCacheWorks(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  const name = "sshcode-autocorrect-probe";
  try {
    const cache = await caches.open(name);
    await cache.put("https://cache-probe.invalid/", new Response("ok"));
    const hit = await cache.match("https://cache-probe.invalid/");
    await caches.delete(name);
    return hit !== undefined;
  } catch {
    return false;
  }
}
