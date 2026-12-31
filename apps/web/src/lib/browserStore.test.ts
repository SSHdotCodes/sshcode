import { afterEach, expect, it, vi } from "vite-plus/test";

import { browserStore } from "./browserStore";

afterEach(() => vi.unstubAllGlobals());

function database() {
  const connection = Object.assign(new EventTarget(), {
    close: vi.fn(),
    transaction: () => {
      const transaction = Object.assign(new EventTarget(), {
        objectStore: () => ({ get: () => ({ result: "kept" }) }),
      });
      queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
      return transaction;
    },
  });
  const open = vi.fn(() => {
    const request = Object.assign(new EventTarget(), { result: connection });
    queueMicrotask(() => request.dispatchEvent(new Event("success")));
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  const run = browserStore("test", "files");
  return { open, connection, read: () => run("readonly", (store) => store.get("one")) };
}

it("retries the next read after the browser refused to open the database", async () => {
  const { open, read } = database();
  open.mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  await expect(read()).rejects.toThrow("unavailable");
  await expect(read()).resolves.toBe("kept");
});

it("lets another window clear the database and opens it again on demand", async () => {
  const { connection, open, read } = database();
  await read();
  connection.dispatchEvent(new Event("versionchange"));
  expect(connection.close).toHaveBeenCalled();
  await expect(read()).resolves.toBe("kept");
  expect(open).toHaveBeenCalledTimes(2);
});
