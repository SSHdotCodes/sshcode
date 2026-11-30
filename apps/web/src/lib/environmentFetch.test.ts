import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Option from "effect/Option";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { environmentFetch } from "./environmentFetch";

const { runPromise } = vi.hoisted(() => ({ runPromise: vi.fn() }));
vi.mock("./runtime", () => ({ runtime: { runPromise } }));
afterEach(() => vi.unstubAllGlobals());

it("does not send an encrypted asset to native fetch when the session service is absent", async () => {
  const nativeFetch = vi.fn();
  vi.stubGlobal("fetch", nativeFetch);
  runPromise.mockResolvedValue(Option.none());
  await expect(environmentFetch(`${pseudoOrigin("mac")}/api/assets/file`)).rejects.toThrow(
    "The encrypted connection is unavailable.",
  );
  expect(nativeFetch).not.toHaveBeenCalled();
});

it("routes encrypted requests through E2E and preserves ordinary fetch options", async () => {
  const nativeFetch = vi.fn(async () => new Response("plain"));
  const encryptedFetch = vi.fn(async () => new Response("encrypted"));
  vi.stubGlobal("fetch", nativeFetch);
  runPromise.mockResolvedValue(Option.some({ fetch: encryptedFetch }));
  const url = `${pseudoOrigin("mac")}/api/assets/file`;
  const init = { headers: { Range: "bytes=0-99" } };
  expect(await (await environmentFetch(url, init)).text()).toBe("encrypted");
  expect(encryptedFetch).toHaveBeenCalledExactlyOnceWith(url, init);
  expect(nativeFetch).not.toHaveBeenCalled();

  expect(await (await environmentFetch("/api/assets/file", init)).text()).toBe("plain");
  expect(nativeFetch).toHaveBeenCalledExactlyOnceWith("/api/assets/file", init);
});
