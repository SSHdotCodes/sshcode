import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import { ThreadId } from "@t3tools/contracts";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ root: "", writeSize: 0, bytesWritten: 0, move: vi.fn() }));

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
    const file = await cache.load(url);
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

  it("writes 50 MiB in bounded chunks when Expo returns a BigInt file size", async () => {
    const { createEnvironmentFileCache } = await import("./environmentFileCache");
    const total = 50 * 1024 * 1024;
    const chunk = 64 * 1024;
    let emitted = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            expect(emitted - state.bytesWritten).toBe(0);
            if (emitted === total) return controller.close();
            emitted += chunk;
            controller.enqueue(new Uint8Array(chunk));
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "content-length": String(total) } },
    );
    const buffer = vi.spyOn(response, "arrayBuffer");
    const file = await createEnvironmentFileCache(async () => response).load(`${origin}/video.mp4`);
    expect(NodeFS.statSync(NodeURL.fileURLToPath(file)).size).toBe(total);
    expect(state.writeSize).toBe(chunk);
    expect(buffer).not.toHaveBeenCalled();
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
