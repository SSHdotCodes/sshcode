import { describe, expect, it, vi } from "vite-plus/test";

import { createIndexedDbModelCache } from "./modelCache.ts";

function fakeRequest<T>(
  run: (request: { result: T; error: DOMException | null }) => void,
): IDBRequest<T> {
  const listeners = new Map<string, Array<() => void>>();
  const request = {
    result: undefined as unknown as T,
    error: null as DOMException | null,
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  queueMicrotask(() => {
    run(request);
    const type = request.error ? "error" : "success";
    for (const listener of listeners.get(type) ?? []) listener();
  });
  return request as unknown as IDBRequest<T>;
}

describe("createIndexedDbModelCache", () => {
  it("retries opening IndexedDB after a transient open failure", async () => {
    const db = {
      transaction: () => ({
        objectStore: () => ({
          get: () =>
            fakeRequest((request) => {
              request.result = undefined;
            }),
        }),
      }),
    } as unknown as IDBDatabase;
    const open = vi
      .fn<IDBFactory["open"]>()
      .mockImplementationOnce(
        () =>
          fakeRequest<IDBDatabase>((request) => {
            request.error = new DOMException("blocked");
          }) as unknown as IDBOpenDBRequest,
      )
      .mockImplementationOnce(
        () =>
          fakeRequest<IDBDatabase>((request) => {
            request.result = db;
          }) as unknown as IDBOpenDBRequest,
      );
    const cache = createIndexedDbModelCache({ open } as unknown as IDBFactory);

    await expect(cache.match("https://example.test/model.bin")).rejects.toThrow("blocked");
    await expect(cache.match("https://example.test/model.bin")).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledTimes(2);
  });
});
