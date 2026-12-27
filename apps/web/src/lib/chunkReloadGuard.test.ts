import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  chunkLoadState,
  clearChunkReloadGuard,
  handleChunkLoadErrors,
  preloadChunk,
  reloadOnceForChunkLoadError,
  trackRequiredChunkLoad,
} from "./chunkReloadGuard";

function createStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe("reloadOnceForChunkLoadError", () => {
  it("reloads on the first failure and lets the second one surface", () => {
    const storage = createStorageStub();
    const reload = vi.fn();

    expect(reloadOnceForChunkLoadError(() => storage, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    expect(reloadOnceForChunkLoadError(() => storage, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again after a successful boot cleared the guard", () => {
    const storage = createStorageStub();
    const reload = vi.fn();

    reloadOnceForChunkLoadError(() => storage, reload);
    clearChunkReloadGuard(() => storage);

    expect(reloadOnceForChunkLoadError(() => storage, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("never reloads when storage is blocked, so a persistent failure cannot loop", () => {
    const reload = vi.fn();
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };

    expect(reloadOnceForChunkLoadError(blocked, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(() => clearChunkReloadGuard(blocked)).not.toThrow();
  });
});

describe("preloadChunk and trackRequiredChunkLoad", () => {
  function stubWindowWithGuard() {
    const storage = createStorageStub();
    const reload = vi.fn();
    const page = Object.assign(new EventTarget(), {
      sessionStorage: storage,
      location: { reload },
    });
    vi.stubGlobal("window", page);
    chunkLoadState.reloadScheduled = false;
    chunkLoadState.chunkLoadFailed = false;
    handleChunkLoadErrors();
    return { page, reload };
  }

  function dispatchPreloadError(page: EventTarget, payload: Error) {
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload });
    page.dispatchEvent(event);
    return event;
  }

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("suppresses vite:preloadError reload only for a failing speculative hover preload", async () => {
    vi.useFakeTimers();
    const { page, reload } = stubWindowWithGuard();
    try {
      const deferred = createDeferred();
      preloadChunk(() => deferred.promise);

      const error = new TypeError("Failed to fetch dynamically imported module: hover.js");
      const preloadEvent = dispatchPreloadError(page, error);
      deferred.reject(error);
      await vi.runAllTimersAsync();

      expect(reload).not.toHaveBeenCalled();
      expect(preloadEvent.defaultPrevented).toBe(false);

      const realEvent = dispatchPreloadError(
        page,
        new TypeError("Failed to fetch dynamically imported module: real.js"),
      );
      expect(reload).toHaveBeenCalledTimes(1);
      expect(realEvent.defaultPrevented).toBe(true);
    } finally {
      vi.useRealTimers();
      chunkLoadState.reloadScheduled = false;
      chunkLoadState.chunkLoadFailed = false;
      vi.unstubAllGlobals();
    }
  });

  it("still reloads when a required load rejects with the same error as a speculative preload", async () => {
    vi.useFakeTimers();
    const { page, reload } = stubWindowWithGuard();
    try {
      const shared = createDeferred();
      preloadChunk(() => shared.promise);
      const requiredPromise = trackRequiredChunkLoad(() => shared.promise).catch(() => {});

      const sharedError = new TypeError("Failed to fetch dynamically imported module: shared.js");
      dispatchPreloadError(page, sharedError);
      shared.reject(sharedError);
      await requiredPromise;
      await vi.runAllTimersAsync();

      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      chunkLoadState.reloadScheduled = false;
      chunkLoadState.chunkLoadFailed = false;
      vi.unstubAllGlobals();
    }
  });
});

describe("a chunk that fails in a window on screen", () => {
  function openWindow({ answerMs = 0 } = {}) {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = createStorageStub();
    const page = Object.assign(new EventTarget(), {
      sessionStorage: storage,
      location: { reload },
    });
    vi.stubGlobal("window", page);
    chunkLoadState.reloadScheduled = false;
    chunkLoadState.chunkLoadFailed = false;
    chunkLoadState.rendered = true;
    const server = { up: false };
    const answers = async () => {
      if (answerMs > 0) await new Promise((resolve) => setTimeout(resolve, answerMs));
      return server.up;
    };
    handleChunkLoadErrors(answers);
    const fail = (error: Error) =>
      page.dispatchEvent(Object.assign(new Event("vite:preloadError"), { payload: error }));
    return { answers, fail, reload, server, storage };
  }
  afterEach(() => {
    chunkLoadState.rendered = false;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const missing = () => new TypeError("Failed to fetch dynamically imported module: page.js");

  it("keeps the window while the server is away and reloads once it answers", async () => {
    const { fail, reload, server, storage } = openWindow();
    fail(missing());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).not.toHaveBeenCalled();
    // The router would otherwise reload on its own at once.
    expect(storage.getItem(`tanstack_router_reload:${missing().message}`)).toBe("1");

    server.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads right away for a chunk a new version no longer has", async () => {
    const { fail, reload, server } = openWindow();
    server.up = true;
    fail(missing());
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks again for a part the user opened, without any reload", async () => {
    const { answers, fail, reload, server } = openWindow();
    const load = async () => {
      if (server.up) return "panel";
      const error = missing();
      fail(error);
      throw error;
    };
    const opened = trackRequiredChunkLoad(load, answers);
    await vi.advanceTimersByTimeAsync(10_000);
    server.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(opened).resolves.toBe("panel");
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload when the panel retry succeeds before the error handler runs", async () => {
    const { fail, reload, server } = openWindow();
    const load = async () => {
      if (server.up) return "panel";
      const error = missing();
      fail(error);
      throw error;
    };
    const opened = trackRequiredChunkLoad(load, async () => {
      const answered = server.up;
      server.up = true;
      return answered;
    });
    await expect(opened).resolves.toBe("panel");
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).not.toHaveBeenCalled();
  });

  it("still reloads for a page that failed at the same moment as such a part", async () => {
    const { answers, fail, reload, server } = openWindow({ answerMs: 50 });
    const load = async () => {
      if (server.up) return "panel";
      const error = missing();
      fail(error);
      throw error;
    };
    void trackRequiredChunkLoad(load, answers);
    fail(missing());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reload).not.toHaveBeenCalled();
    server.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
