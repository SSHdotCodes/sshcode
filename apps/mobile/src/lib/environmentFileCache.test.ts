import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { ThreadId } from "@t3tools/contracts";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  root: "",
  writeSize: 0,
  bytesWritten: 0,
  mtimeReads: 0,
  move: vi.fn(),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, data: string) =>
    NodeCrypto.createHash("sha256").update(data).digest("hex"),
}));

vi.mock("expo-file-system", () => {
  class Entry {
    readonly uri: string;
    constructor(parent: string | Entry, name?: string) {
      const uri = typeof parent === "string" ? parent : parent.uri;
      this.uri = name ? `${uri}/${encodeURIComponent(name)}` : uri;
    }
    get path() {
      return NodeURL.fileURLToPath(this.uri);
    }
    get info() {
      return NodeFS.statSync(this.path, { throwIfNoEntry: false });
    }
    get exists() {
      return this.info !== undefined;
    }
    get name() {
      return this.path.split("/").at(-1)!;
    }
    delete() {
      NodeFS.rmSync(this.path, { recursive: true, force: true });
    }
  }
  class Directory extends Entry {
    create() {
      NodeFS.mkdirSync(this.path, { recursive: true });
    }
    list() {
      return NodeFS.readdirSync(this.path, { withFileTypes: true }).map((entry) =>
        entry.isDirectory() ? new Directory(this, entry.name) : new File(this, entry.name),
      );
    }
  }
  class File extends Entry {
    get modificationTime() {
      state.mtimeReads++;
      return this.info?.mtimeMs ?? null;
    }
    get size() {
      return BigInt(this.info?.size ?? 0);
    }
    create() {
      NodeFS.writeFileSync(this.path, "");
    }
    writeSync(value: string) {
      NodeFS.writeFileSync(this.path, value);
    }
    text() {
      return NodeFSP.readFile(this.path, "utf8");
    }
    async move(target: File) {
      state.move(this.uri, target.uri);
      await NodeFSP.rename(this.path, target.path);
    }
    open(mode: string) {
      const file = NodeFSP.open(this.path, "r+");
      return {
        offset: mode === "wa" ? Number(this.size) : 0,
        async writeBytes(bytes: Uint8Array) {
          state.writeSize = Math.max(state.writeSize, bytes.length);
          await (await file).write(bytes, 0, bytes.length, this.offset);
          state.bytesWritten += bytes.length;
          this.offset += bytes.length;
        },
        close: async () => (await file).close(),
      };
    }
  }
  return {
    Directory,
    File,
    FileMode: { Append: "wa" },
    Paths: {
      get cache() {
        return state.root;
      },
    },
  };
});

const dirs = useTempDirs();

beforeEach(() => {
  state.root = NodeURL.pathToFileURL(dirs("t3-e2e-cache-")).href;
  state.writeSize = 0;
  state.mtimeReads = 0;
  state.bytesWritten = 0;
  state.move.mockClear();
});

const origin = "https://mac.e2e.invalid";
const resource = {
  _tag: "media-file",
  threadId: ThreadId.make("thread"),
  path: "screens/report.png",
} as const;

describe("encrypted phone file cache", () => {
  const video = `${origin}/api/assets/signed/review_draft1.mp4`;
  const videoIdentity = JSON.stringify({ ...resource, path: "review_draft1.mp4" });
  const mb = 1024 * 1024;

  it("reports large video bytes to a late subscriber and keeps its download after the first cancels", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      cancel,
      start(controller) {
        controller.enqueue(new Uint8Array(mb));
      },
    });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(body, { headers: { "content-length": String(148 * mb), etag: '"video"' } }),
      )
      .mockResolvedValueOnce(new Response("replaced"));
    const cache = createEnvironmentFileCache(request);
    const first = new AbortController();
    const second = new AbortController();
    const started = Promise.withResolvers<number>();
    const initial = cache.load(video, videoIdentity, {
      signal: first.signal,
      onProgress: started.resolve,
    });
    expect(await started.promise).toBe(1 / 148);
    const joined = Promise.withResolvers<void>();
    const other = cache.load(video, videoIdentity, {
      signal: second.signal,
      onBytes: (written, total) => {
        expect([written, total]).toEqual([mb, 148 * mb]);
        joined.resolve();
      },
    });
    await joined.promise;
    first.abort();
    await expect(initial).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    second.abort();
    await expect(other).rejects.toThrow();
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(state.move).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    // Retrying while the old writer closes must wait for it and use the partial.
    const retry = await cache.load(video, videoIdentity);
    expect(request.mock.calls[1]?.[1]?.headers).toEqual({
      Range: `bytes=${mb}-`,
      "If-Range": '"video"',
    });
    expect(await NodeFSP.readFile(NodeURL.fileURLToPath(retry), "utf8")).toBe("replaced");
  });

  it("rejects a video above the phone limit before writing and gives both sizes", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const cache = createEnvironmentFileCache(
      async () => new Response("unused", { headers: { "content-length": String(201 * mb) } }),
    );
    await expect(cache.load(video, videoIdentity)).rejects.toThrow(/201 MB.*200 MB/);
    expect(state.bytesWritten).toBe(0);
  });

  it("distinguishes a refused video from a broken connection", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const cache = createEnvironmentFileCache(async () => new Response(null, { status: 403 }));
    await expect(cache.load(video, videoIdentity)).rejects.toThrow(/server refused.*403/i);
  });

  it("does not publish a large video interrupted mid-stream, even with unknown length", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (state.bytesWritten === 3 * mb) controller.error(new TypeError("session closed"));
          else controller.enqueue(new Uint8Array(mb));
        },
      },
      { highWaterMark: 0 },
    );
    const cache = createEnvironmentFileCache(async () => new Response(body));
    const onBytes = vi.fn();
    await expect(cache.load(video, videoIdentity, { onBytes })).rejects.toThrow("session closed");
    expect(onBytes).toHaveBeenLastCalledWith(3 * mb, undefined);
    expect(state.move).not.toHaveBeenCalled();
  });

  it("does not alias same-named assets, persist the token, or miss after a new token", async () => {
    const { createEnvironmentFileCache, environmentFileIdentity } =
      await import("./environmentFileCache");
    const request = vi.fn(async () => new Response("one"));
    const cache = createEnvironmentFileCache(request);
    const identity = environmentFileIdentity(resource);
    const first = await cache.load(`${origin}/api/assets/token-a/report.png`, identity);
    const refreshed = await cache.load(`${origin}/api/assets/token-b/report.png`, identity);
    const different = await cache.load(
      `${origin}/api/assets/token-c/report.png`,
      environmentFileIdentity({ ...resource, path: "other/report.png" }),
    );
    expect(first).toBe(refreshed);
    expect(first).not.toBe(different);
    expect(first).toMatch(/\/e2e-files\/[a-f0-9]{64}\//);
    expect(first).not.toContain("token");
    expect(request).toHaveBeenCalledTimes(2);
    // Synchronous peek hits across refreshed signed tokens, preserves hash, and clears cleanly.
    expect(cache.peek(`${origin}/api/assets/token-d/report.png#page=2`, identity)).toBe(
      `${first}#page=2`,
    );
    // iOS emptied the cache folder: nothing points at the missing file.
    NodeFS.rmSync(NodeURL.fileURLToPath(first), { force: true });
    expect(cache.peek(`${origin}/api/assets/token-d/report.png`, identity)).toBeNull();
    await cache.clear();
    expect(cache.peek(`${origin}/api/assets/token-d/report.png`, identity)).toBeNull();
  });

  // PHONE_FILE_CACHE_BENCH=1 pnpm exec vp test run src/lib/environmentFileCache.test.ts
  it.skipIf(process.env.PHONE_FILE_CACHE_BENCH !== "1").each([100, 500])(
    "measures a cache miss with %i existing encrypted files",
    async (count) => {
      const { createEnvironmentFileCache } = await import("./environmentFileCache");
      const root = NodePath.join(NodeURL.fileURLToPath(state.root), "e2e-files");
      const image = new Uint8Array(4096);
      for (let i = 0; i < count; i++) {
        const dir = NodePath.join(root, i.toString(16).padStart(64, "0"));
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "used"), "");
        NodeFS.writeFileSync(NodePath.join(dir, "file.png"), image);
      }
      const cache = createEnvironmentFileCache(async () => new Response(image));
      const samples: number[] = [];
      for (let i = -2; i < 15; i++) {
        const start = performance.now();
        const uri = await cache.load(`${origin}/image-${i}.png`);
        const elapsed = performance.now() - start;
        expect(NodeFS.statSync(NodeURL.fileURLToPath(uri)).size).toBe(image.length);
        if (i >= 0) samples.push(elapsed);
      }
      samples.sort((a, b) => a - b);
      process.stdout.write(
        JSON.stringify({
          count,
          samples: samples.length,
          p50Ms: samples[7],
          p90Ms: samples[13],
          mtimeReads: state.mtimeReads,
        }) + "\n",
      );
    },
    30_000,
  );

  it("uses persisted recency for older entries only when eviction is necessary", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const request = async () => new Response("123");
    const first = createEnvironmentFileCache(request, 6);
    const newer = NodeURL.fileURLToPath(await first.load(`${origin}/newer`));
    const older = NodeURL.fileURLToPath(await first.load(`${origin}/older`));
    expect(state.mtimeReads).toBe(0);
    NodeFS.utimesSync(NodePath.join(NodePath.dirname(newer), "used"), 2000, 2000);
    NodeFS.utimesSync(NodePath.join(NodePath.dirname(older), "used"), 1000, 1000);
    const restarted = createEnvironmentFileCache(request, 6);
    await restarted.load(`${origin}/latest`);
    expect(NodeFS.existsSync(newer)).toBe(true);
    expect(NodeFS.existsSync(older)).toBe(false);
  });

  it("evicts the least recently used completed file when the byte budget is exceeded", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const request = vi.fn(async () => new Response("123"));
    const cache = createEnvironmentFileCache(request, 6);
    const a = await cache.load(`${origin}/a`);
    const b = await cache.load(`${origin}/b`);
    await cache.load(`${origin}/a`);
    const c = await cache.load(`${origin}/c`);
    expect(NodeFS.statSync(NodeURL.fileURLToPath(a)).size).toBe(3);
    expect(NodeFS.statSync(NodeURL.fileURLToPath(b), { throwIfNoEntry: false })).toBeUndefined();
    expect(NodeFS.statSync(NodeURL.fileURLToPath(c)).size).toBe(3);
  });

  it("resumes from the last byte written with Range and If-Range after interruption", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (state.bytesWritten > 0) controller.error(new Error("session closed"));
          else controller.enqueue(new Uint8Array([1, 2]));
        },
      },
      { highWaterMark: 0 },
    );
    const request = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(body, { headers: { etag: '"asset-1"', "content-length": "4" } }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([3, 4]), {
          status: 206,
          headers: { etag: '"asset-1"', "content-range": "bytes 2-3/4" },
        }),
      );
    const cache = createEnvironmentFileCache(request);
    const url = `${origin}/video.mp4`;
    await expect(cache.load(url)).rejects.toThrow("session closed");
    expect(state.move).not.toHaveBeenCalled();
    const onBytes = vi.fn();
    const file = await cache.load(url, undefined, { onBytes });
    expect(onBytes.mock.calls).toEqual([
      [2, 4],
      [4, 4],
    ]);
    const headers = new Headers(request.mock.calls[1]?.[1]?.headers);
    expect(headers.get("range")).toBe("bytes=2-");
    expect(headers.get("if-range")).toBe('"asset-1"');
    expect([...(await NodeFSP.readFile(NodeURL.fileURLToPath(file)))]).toEqual([1, 2, 3, 4]);
  });

  it("does not splice a changed representation into a partially downloaded file", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const request = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("old", { headers: { etag: '"old"', "content-length": "6" } }),
      )
      .mockResolvedValueOnce(
        new Response("new", {
          status: 206,
          headers: { etag: '"new"', "content-range": "bytes 3-5/6" },
        }),
      );
    const cache = createEnvironmentFileCache(request);
    const url = `${origin}/video.mp4`;
    await expect(cache.load(url)).rejects.toThrow();
    await expect(cache.load(url)).rejects.toThrow();
    expect(state.move).not.toHaveBeenCalled();
  });

  it.each([48_875_904, 48_885_817, 50 * mb])(
    "streams %i video bytes in bounded chunks and reports the final short chunk",
    async (total) => {
      const { createEnvironmentFileCache } = await import("./environmentFileCache");
      const chunk = 64 * 1024;
      const resume = Promise.withResolvers<void>();
      const firstWrite = Promise.withResolvers<number>();
      let emitted = 0;
      const response = new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              expect(emitted - state.bytesWritten).toBe(0);
              if (emitted === total) return controller.close();
              if (emitted === chunk) await resume.promise;
              const length = Math.min(chunk, total - emitted);
              emitted += length;
              controller.enqueue(new Uint8Array(length));
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-length": String(total) } },
      );
      const buffer = vi.spyOn(response, "arrayBuffer");
      const onBytes = vi.fn((written: number, _total: number | undefined) => {
        if (written > 0) firstWrite.resolve(written);
      });
      const loading = createEnvironmentFileCache(async () => response).load(video, videoIdentity, {
        onBytes,
      });
      expect(await firstWrite.promise).toBe(chunk);
      expect(state.move).not.toHaveBeenCalled();
      expect(onBytes).toHaveBeenLastCalledWith(chunk, total);
      resume.resolve();
      const file = await loading;
      expect(onBytes).toHaveBeenLastCalledWith(total, total);
      expect(NodeFS.statSync(NodeURL.fileURLToPath(file)).size).toBe(total);
      expect(state.writeSize).toBe(chunk);
      expect(buffer).not.toHaveBeenCalled();
    },
  );

  it("preserves the download abort failure when clear() removes the cache root mid-flight", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const started = Promise.withResolvers<void>();
    const request = vi.fn<typeof fetch>((_input, init) => {
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Download aborted", "AbortError")),
          { once: true },
        );
      });
    });
    const cache = createEnvironmentFileCache(request);
    const loading = cache.load(video, videoIdentity);
    await started.promise;
    await cache.clear();
    await expect(loading).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("encrypted native presenters", () => {
  it.each([
    "https://mac.e2e.invalid/video",
    "https://real.example/video",
    "content://video",
    "data:video/mp4,abc",
  ])("refuses %s before invoking a native presenter", async (uri) => {
    const { requireNativePresentationUri } = await import("./nativePresentationUri");
    expect(() => requireNativePresentationUri(uri, true)).toThrow(/local file/i);
    if (!uri.startsWith(origin)) expect(requireNativePresentationUri(uri, false)).toBe(uri);
    else expect(() => requireNativePresentationUri(uri, false)).toThrow(/local file/i);
    expect(requireNativePresentationUri("file:///cache/video.mp4", true)).toBe(
      "file:///cache/video.mp4",
    );
  });
});
