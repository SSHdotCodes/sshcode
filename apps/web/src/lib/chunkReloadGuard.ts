// Split chunks are fetched lazily, so a deploy (or desktop server swap)
// between page load and a later fetch can 404 the old hashed assets. One
// reload picks up the fresh index.html. A sessionStorage flag keeps a
// persistent failure from becoming a reload loop, and a successful boot clears
// it so the next stale deploy gets its own single reload.
const CHUNK_RELOAD_GUARD_KEY = "t3code:chunk-load-reloaded";

/**
 * Called from the `vite:preloadError` listener. Reloads at most once per
 * failure streak and returns whether it did, so the caller knows whether to
 * swallow the event or let the error surface through the normal paths.
 */
export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
): boolean {
  let alreadyReloaded: boolean;
  try {
    const storage = getStorage();
    alreadyReloaded = storage.getItem(CHUNK_RELOAD_GUARD_KEY) === "1";
    if (!alreadyReloaded) storage.setItem(CHUNK_RELOAD_GUARD_KEY, "1");
  } catch {
    // Without storage the guard cannot survive a reload, so a persistent
    // failure would loop forever. Let the error surface instead.
    return false;
  }
  if (alreadyReloaded) return false;
  reload();
  return true;
}

/** Clears the guard after a successful boot so a later stale deploy can reload again. */
export function clearChunkReloadGuard(getStorage: () => Storage = () => window.sessionStorage) {
  try {
    getStorage().removeItem(CHUNK_RELOAD_GUARD_KEY);
  } catch {
    // Blocked storage never held the flag.
  }
}

export const chunkLoadState = { reloadScheduled: false, chunkLoadFailed: false };

let pendingSpeculativePreloads = 0;
const speculativePreloadErrors = new WeakSet<object>();
const requiredChunkLoadErrors = new WeakSet<object>();

/**
 * Warms a lazy chunk on hover/focus without triggering a full-page reload if
 * the speculative fetch fails (for example offline or across a deploy).
 */
export function preloadChunk(load: () => Promise<unknown>): void {
  pendingSpeculativePreloads += 1;
  let promise: Promise<unknown>;
  try {
    promise = load();
  } catch (error) {
    if (typeof error === "object" && error !== null) speculativePreloadErrors.add(error);
    pendingSpeculativePreloads -= 1;
    return;
  }
  void promise
    .catch((error: unknown) => {
      if (typeof error === "object" && error !== null) speculativePreloadErrors.add(error);
    })
    .finally(() => {
      pendingSpeculativePreloads -= 1;
    });
}

/**
 * Marks errors from a user-initiated lazy chunk load as required so a concurrent
 * speculative preload of the same chunk cannot suppress the one-shot reload.
 */
export function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = load();
  } catch (error) {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  }
  return promise.catch((error: unknown) => {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  });
}

function scheduleChunkReload(): boolean {
  if (!reloadOnceForChunkLoadError()) return false;
  chunkLoadState.reloadScheduled = true;
  return true;
}

export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (pendingSpeculativePreloads > 0 && typeof payload === "object" && payload !== null) {
      // Wait for the microtask checkpoint so the rejecting import's catch handler
      // can tag `payload` before deciding whether this error came from a hover preload.
      setTimeout(() => {
        if (speculativePreloadErrors.has(payload) && !requiredChunkLoadErrors.has(payload)) return;
        chunkLoadState.chunkLoadFailed = true;
        scheduleChunkReload();
      }, 0);
      return;
    }
    chunkLoadState.chunkLoadFailed = true;
    if (scheduleChunkReload()) event.preventDefault();
  });
}
