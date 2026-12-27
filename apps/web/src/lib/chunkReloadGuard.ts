import { serverRetryDelayMs } from "./serverRetry";

// Split chunks are fetched lazily, so a deploy (or desktop server swap)
// between page load and a later fetch can 404 the old hashed assets. One
// reload picks up the fresh index.html. A sessionStorage flag keeps a
// persistent failure from becoming a reload loop, and a successful boot clears
// it so the next stale deploy gets its own single reload.
//
// A server that is away fails the same fetches. Reloading then would trade the
// open window for the browser's own error page, so a window that is already on
// screen waits until its server answers.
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

export const chunkLoadState = { reloadScheduled: false, chunkLoadFailed: false, rendered: false };

const ANSWER_TIMEOUT_MS = 5_000;

/** Whether a reload would bring this page back. The Mac app's page comes from its own files. */
async function pageAnswers(): Promise<boolean> {
  if (!window.location.protocol.startsWith("http")) return true;
  try {
    // oxlint-disable-next-line t3code/no-plaintext-environment-io -- The app's own static page, the one a reload fetches next.
    const response = await fetch(window.location.href, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

async function untilPageAnswers(answers: () => Promise<boolean>): Promise<void> {
  const since = Date.now();
  while (!(await answers())) {
    await new Promise((resolve) => setTimeout(resolve, serverRetryDelayMs(Date.now() - since)));
  }
}

let pendingSpeculativePreloads = 0;
const speculativePreloadErrors = new WeakSet<object>();
const requiredChunkLoadErrors = new WeakSet<object>();
/** Both handlers must agree about the outage, even if the server returns between them. */
const pageChecks = new WeakMap<object, Promise<boolean>>();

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
    if (isObject(error)) speculativePreloadErrors.add(error);
    pendingSpeculativePreloads -= 1;
    return;
  }
  void promise
    .catch((error: unknown) => {
      if (isObject(error)) speculativePreloadErrors.add(error);
    })
    .finally(() => {
      pendingSpeculativePreloads -= 1;
    });
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/**
 * A lazy chunk the user asked for. While the server is away it is asked for again until it
 * arrives, so its place shows its loading state instead of taking the window down. Its errors
 * count as required, so a concurrent speculative preload cannot suppress the one-shot reload.
 */
export async function trackRequiredChunkLoad<T>(
  load: () => Promise<T>,
  answers: () => Promise<boolean> = pageAnswers,
): Promise<T> {
  for (;;) {
    try {
      return await load();
    } catch (error) {
      if (!isObject(error)) throw error;
      requiredChunkLoadErrors.add(error);
      if (!chunkLoadState.rendered) throw error;
      const check = answers();
      pageChecks.set(error, check);
      if (await check) throw error;
      await untilPageAnswers(answers);
    }
  }
}

function scheduleChunkReload(): boolean {
  if (!reloadOnceForChunkLoadError()) return false;
  chunkLoadState.reloadScheduled = true;
  return true;
}

/** The router reloads a page whose chunk is missing on its own, unless it already did once. */
function keepRouterFromReloading(error: unknown): void {
  if (!(error instanceof Error)) return;
  try {
    window.sessionStorage.setItem(`tanstack_router_reload:${error.message}`, "1");
  } catch {
    // Without storage the router does not reload either.
  }
}

export function handleChunkLoadErrors(answers: () => Promise<boolean> = pageAnswers) {
  let waiting = false;
  const reloadOnceItAnswers = async (error: unknown) => {
    // The rejecting import's own handlers tag the error first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const tagged = isObject(error);
    if (tagged && speculativePreloadErrors.has(error) && !requiredChunkLoadErrors.has(error))
      return;
    // A load that is tried again comes back here if its chunk is really gone.
    const check = tagged ? pageChecks.get(error) : undefined;
    if (check && !(await check)) return;
    chunkLoadState.chunkLoadFailed = true;
    if (waiting) return;
    waiting = true;
    await untilPageAnswers(answers);
    scheduleChunkReload();
    waiting = false;
  };
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (chunkLoadState.rendered) {
      keepRouterFromReloading(payload);
      void reloadOnceItAnswers(payload);
      return;
    }
    if (pendingSpeculativePreloads > 0 && isObject(payload)) {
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
