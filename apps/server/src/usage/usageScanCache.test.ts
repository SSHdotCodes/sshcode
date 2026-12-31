import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  decodeScanCache,
  dedupeWithinFile,
  encodeScanCache,
  makeScanCacheWriter,
  pruneScanCache,
  readScanCache,
  type CachedFile,
  type ScanCache,
  type ScanCacheDocument,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "claude",
      records,
      tailRecords: [],
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("only skips older files whose durable billed keys the destination already holds", () => {
    const a = record();
    const b = record({ dedupeKey: "msg_2:" });
    const unkeyed = record({ dedupeKey: null });
    const saved = cacheWith([
      ["/same", 10, [a]],
      ["/append", 10, [a]],
      ["/unkeyed", 10, [unkeyed]],
      ["/new", 10, [a]],
      ["/newer", 11, [a]],
      ["/larger", 10, [a, unkeyed]],
      ["/rewritten", 10, [a, b]],
      ["/reordered", 10, [a, b]],
      ["/different-provider", 10, [a]],
    ]);
    const current = cacheWith([
      ["/same", 10, [a]],
      ["/append", 11, [a, b]],
      ["/unkeyed", 11, [a]],
      ["/newer", 10, [a]],
      ["/larger", 10, [a]],
      ["/rewritten", 10, [a, unkeyed]],
      ["/reordered", 11, [b, a]],
    ]);
    current.set("/different-provider", { ...current.get("/same")!, provider: "codex" });
    const document = encodeScanCache(saved);
    const delta = decodeScanCache(document, TEST_FORMAT_MAP, { mergingInto: current });
    expect([...delta.keys()]).toEqual([
      "/new",
      "/newer",
      "/larger",
      "/rewritten",
      "/reordered",
      "/different-provider",
    ]);
    for (const [path, entry] of delta) expect(entry).toEqual(saved.get(path));
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(saved);
  });

  it.each(["s:p:grok-4.5", "s:p:1786000000000:grok-4.5"])(
    "re-reads only old Grok files and matches saved copies with key %s",
    (dedupeKey) => {
      const original: ScanCache = new Map();
      original.set("/kimi", {
        ...cacheWith([["/kimi", 100, [record({ provider: "kimi" })]]]).get("/kimi")!,
        provider: "kimi",
      });
      const saved = record({ provider: "grok", model: "grok-4.5", sessionId: "s", dedupeKey });
      original.set("/grok/updates.jsonl", {
        size: 90,
        mtimeMs: 100,
        provider: "grok",
        records: [saved],
        tailRecords: [{ ...saved, dedupeKey: null }],
        position: position(),
      });

      const restored = decodeScanCache(
        { ...encodeScanCache(original), version: 6 },
        TEST_FORMAT_MAP,
      );
      expect(restored.get("/kimi")).toEqual(original.get("/kimi"));
      expect(restored.get("/grok/updates.jsonl")).toEqual({
        ...original.get("/grok/updates.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
        records: [{ ...saved, dedupeKey: "s:p:1786000000000:grok-4.5" }],
      });
    },
  );

  it("keeps deleted Codex history but re-reads live v8 rollouts for equal replies", () => {
    const original = cacheWith([["/claude", 100, [record()]]]);
    const saved = record({ provider: "codex", dedupeKey: null });
    original.set("/codex", {
      size: 90,
      mtimeMs: 100,
      provider: "codex",
      records: [saved],
      tailRecords: [],
      position: position(),
    });
    const restored = decodeScanCache({ ...encodeScanCache(original), version: 8 }, TEST_FORMAT_MAP);
    expect(restored.get("/claude")).toEqual(original.get("/claude"));
    expect(restored.get("/codex")?.records).toEqual([saved]);
    expect(restored.get("/codex")?.size).toBe(-1);
    expect(restored.get("/codex")?.position.resumeOffset).toBe(0);
  });

  it("keeps hour-long cache writes, and re-reads older Claude files once to find them", () => {
    const original = cacheWith([
      ["/a.jsonl", 100, [record({ hourCacheCreationTokens: 7 }), record({ dedupeKey: "msg_2:" })]],
    ]);
    const encoded = encodeScanCache(original);
    expect(decodeScanCache(JSON.parse(JSON.stringify(encoded)), TEST_FORMAT_MAP)).toEqual(original);
    const older = decodeScanCache({ ...encoded, version: 7 }, TEST_FORMAT_MAP).get("/a.jsonl");
    expect(older?.records).toHaveLength(2);
    expect(older?.size).toBe(-1);
    expect(older?.position.resumeOffset).toBe(0);
  });

  it("retains old billed history but forces live v5 files to re-read for timing", () => {
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const restored = decodeScanCache({ ...encoded, version: 5 }, TEST_FORMAT_MAP);
    expect(restored.get("/a.jsonl")?.records).toEqual([record()]);
    expect(restored.get("/a.jsonl")?.size).toBe(-1);
    expect(restored.get("/a.jsonl")?.position.resumeOffset).toBe(0);
  });

  it("round trips new harnesses without changing existing v5 cache rows", () => {
    const original: ScanCache = new Map();
    for (const provider of ["qwen-code", "kimi"] as const) {
      original.set(`/${provider}.jsonl`, {
        size: 100,
        mtimeMs: 1000,
        provider,
        records: [record({ provider })],
        tailRecords: [],
        position: position({ state: provider === "kimi" ? { sessionId: "session-a" } : null }),
      });
    }
    expect(decodeScanCache(encodeScanCache(original), TEST_FORMAT_MAP)).toEqual(original);
  });
  it("restores records unchanged", () => {
    const original = cacheWith([
      [
        "/a.jsonl",
        100,
        [record(), record({ dedupeKey: "msg_2:", model: "claude-opus-5-5", speed: "fast" })],
      ],
      ["/b.jsonl", 200, [record({ sessionId: "session-b", reportedCostUsd: 1.5 })]],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      mtimeMs: 300,
      provider: "grok",
      records: [
        record({ provider: "grok", model: "grok-4.5-build", dedupeKey: "s:p:grok-4.5-build" }),
      ],
      tailRecords: [record({ provider: "grok", model: "grok-4.5-build", dedupeKey: null })],
      position: position({ resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    original.set("/codex.jsonl", {
      size: 80,
      mtimeMs: 400,
      provider: "codex",
      records: [
        record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null, speed: "ultrafast" }),
      ],
      tailRecords: [],
      position: position({
        state: {
          triggerMs: null,
          responseStartMs: null,
          responseEndMs: null,
          model: "gpt-6-astra",
          speed: "ultrafast",
          sessionId: "session-c",
          lastUsageSignature: '{"input_tokens":1}',
          lastTotalTokens: 1,
          sawSessionMeta: true,
          suppressingForkCopies: false,
          forkCopyAnchorMs: 0,
        },
      }),
    });

    const restored = decodeScanCache(
      JSON.parse(JSON.stringify(encodeScanCache(original))),
      TEST_FORMAT_MAP,
    );

    expect(restored.size).toBe(4);
    expect(restored.get("/a.jsonl")).toEqual(original.get("/a.jsonl"));
    expect(restored.get("/b.jsonl")).toEqual(original.get("/b.jsonl"));
    expect(restored.get("/grok.jsonl")).toEqual(original.get("/grok.jsonl"));
    expect(restored.get("/codex.jsonl")).toEqual(original.get("/codex.jsonl"));
  });

  it("drops an entry whose persisted parse state is corrupt", () => {
    // Resuming with a bad reducer state would attach appended usage to the
    // wrong model or replay fork-copied history; that entry must cold parse.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": { ...encoded.files["/a.jsonl"]!, cs: { model: 42 } },
      },
    };

    expect(
      decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP).has("/a.jsonl"),
    ).toBe(false);
  });

  it("drops an entry whose guard length is outside the supported range", () => {
    // The guard length sizes a Buffer in the reader; a bogus value would make
    // every parse of that file fail and silently drop its usage.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = {
      ...encoded,
      files: { "/a.jsonl": { ...encoded.files["/a.jsonl"]!, gl: 1e20 } },
    };

    expect(
      decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP).has("/a.jsonl"),
    ).toBe(false);
  });

  it("drops an entry whose speed is not a known index", () => {
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record({ speed: "fast" })]]]));
    const row = encoded.files["/a.jsonl"]!.r[0]!;
    const poisoned = {
      ...encoded,
      files: { "/a.jsonl": { ...encoded.files["/a.jsonl"]!, r: [[...row.slice(0, 10), true]] } },
    };

    expect(
      decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP).has("/a.jsonl"),
    ).toBe(false);
  });

  it("rejects a document from before records carried a speed", () => {
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const previous = { ...encoded, version: 3 };

    expect(decodeScanCache(JSON.parse(JSON.stringify(previous)), TEST_FORMAT_MAP).size).toBe(0);
  });

  it.effect("lets other work run during a large restore without publishing a truncated cache", () =>
    Effect.gen(function* () {
      const original = cacheWith(
        Array.from({ length: 1000 }, (_, index) => [
          `/chat,\n${index}`,
          index,
          [record({ dedupeKey: "x".repeat(1000) + index, sessionId: String(index) })],
        ]),
      );
      const { bytes } = yield* makeScanCacheWriter()(original, { sources: {} });
      const raw = Buffer.from(bytes).toString();
      const restoring = yield* readScanCache(raw, TEST_FORMAT_MAP).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(restoring.pollUnsafe()).toBeUndefined();
      const { cache } = yield* Fiber.join(restoring);
      expect(cache).toEqual(original);
      const delta = yield* readScanCache(raw, TEST_FORMAT_MAP, { mergingInto: cache });
      expect(delta.cache.size).toBe(0);
      const corruptLastFile = raw.replace("x999", 'x"999');
      expect(yield* Effect.isFailure(readScanCache(corruptLastFile, TEST_FORMAT_MAP))).toBe(true);
      expect(yield* Effect.isFailure(readScanCache(raw.slice(0, -8), TEST_FORMAT_MAP))).toBe(true);
    }),
  );

  it.effect("rewrites only changed entries and still restores the whole cache", () =>
    Effect.gen(function* () {
      const write = makeScanCacheWriter();
      const parse = ({ bytes }: ScanCacheDocument) => JSON.parse(Buffer.from(bytes).toString());
      const cache = cacheWith([
        ["/a.jsonl", 100, [record()]],
        ["/b.jsonl", 200, [record({ sessionId: "session-b" })]],
      ]);
      const sources = { "claude\u0000/projects": { dir: "/projects", volumeId: "1:2" } };
      const first = yield* write(cache, { sources });
      expect(decodeScanCache(parse(first), TEST_FORMAT_MAP)).toEqual(cache);

      // The replacement adds intern entries; /a's memoised indexes must hold.
      cache.set("/b.jsonl", {
        ...cache.get("/b.jsonl")!,
        size: 30,
        records: [
          record({ sessionId: "session-c", model: "claude-opus-5-5", dedupeKey: "msg_3:" }),
        ],
      });
      // Read only to encode it, so an unchanged entry is copied instead.
      const { records } = cache.get("/a.jsonl")!;
      let encoded = 0;
      Object.defineProperty(cache.get("/a.jsonl")!, "records", {
        get: () => {
          encoded += 1;
          return records;
        },
      });
      const document = parse(yield* write(cache, { sources }, first));
      expect(encoded).toBe(0);
      expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
      expect(document.sources).toEqual(sources);
    }),
  );

  it.effect("copies entries through a hundred saves as if each had been encoded anew", () =>
    Effect.gen(function* () {
      let seed = 7;
      const next = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
      const write = makeScanCacheWriter();
      const cache: ScanCache = new Map();
      const put = (path: string) =>
        cache.set(path, {
          ...cacheWith([[path, next(1000), []]]).get(path)!,
          records: Array.from({ length: next(4) }, () =>
            // Longer in bytes than in characters, and with a separator's own characters.
            record({ sessionId: `sessión-${next(30)}`, dedupeKey: `"},\n"${next(9)}:工具` }),
          ),
        });
      let saved: ScanCacheDocument | undefined;
      for (let save = 0; save < 100; save += 1) {
        for (let edit = next(6); edit > 0; edit -= 1) {
          const path = `/é\n${next(20)}.jsonl`;
          if (next(4) === 0) cache.delete(path);
          else put(path);
        }
        saved = yield* write(cache, { sources: { save: "x".repeat(next(50)) } }, saved);
        const text = Buffer.from(saved.bytes).toString();
        expect(decodeScanCache(JSON.parse(text), TEST_FORMAT_MAP)).toEqual(cache);
        const restored = yield* readScanCache(text, TEST_FORMAT_MAP);
        expect([...restored.cache.keys()]).toEqual([...cache.keys()]);
      }
    }),
  );

  it("interns repeated model and session strings", () => {
    const encoded = encodeScanCache(
      cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" }), record()]]]),
    );

    expect(encoded.models).toEqual(["claude-fable-5"]);
    expect(encoded.sessions).toEqual(["session-a"]);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    // A bad cache should cost one cold scan, never a broken page.
    expect(decodeScanCache(null, TEST_FORMAT_MAP).size).toBe(0);
    expect(decodeScanCache("nonsense", TEST_FORMAT_MAP).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, TEST_FORMAT_MAP).size,
    ).toBe(0);
  });

  it("skips malformed file entries but keeps good ones", () => {
    const encoded = encodeScanCache(cacheWith([["/good.jsonl", 100, [record()]]]));
    const withJunk = {
      ...encoded,
      files: { ...encoded.files, "/bad.jsonl": { s: "nope", m: 1, p: "claude", r: [] } },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(withJunk)), TEST_FORMAT_MAP);
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });

  it("rejects the whole cache when an intern table holds a non-string", () => {
    // models: [1] would pass the undefined guard, put a number in a record's
    // model, and crash lookupRate at aggregate time.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = { ...encoded, models: [1] };

    expect(decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP).size).toBe(0);
  });

  it("drops the whole entry when any row is corrupt, forcing a cold re-parse", () => {
    // Keeping the surviving rows under the original (size, mtime) would read
    // as a valid warm hit and the file would never be re-parsed.
    const encoded = encodeScanCache(
      cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" })]]]),
    );
    const rows = encoded.files["/a.jsonl"]!.r;
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": {
          ...encoded.files["/a.jsonl"]!,
          r: [rows[0]!, [...rows[1]!.slice(0, 3), "not-a-number", ...rows[1]!.slice(4)]],
        },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP);
    expect(restored.has("/a.jsonl")).toBe(false);
  });
});

describe("pruneScanCache", () => {
  const retentionCutoffMs = 1000;

  it("drops entries older than retention", () => {
    const cache = cacheWith([["/old.jsonl", 500, [record()]]]);

    const removed = pruneScanCache(cache, retentionCutoffMs);

    expect(removed).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("keeps entries whose file has disappeared", () => {
    const cache = cacheWith([["/gone.jsonl", 5000, [record()]]]);

    pruneScanCache(cache, retentionCutoffMs);

    expect(cache.size).toBe(1);
  });
});

describe("dedupeWithinFile", () => {
  it("keeps the first record per dedupe key", () => {
    const kept = dedupeWithinFile([
      record({ totals: { ...record().totals, outputTokens: 1 } }),
      record({ totals: { ...record().totals, outputTokens: 999 } }),
      record({ dedupeKey: "msg_2:" }),
    ]);

    expect(kept).toHaveLength(2);
    expect(kept[0]?.totals.outputTokens).toBe(1);
  });

  it("keeps every record that has no dedupe key", () => {
    expect(
      dedupeWithinFile([record({ dedupeKey: null }), record({ dedupeKey: null })]),
    ).toHaveLength(2);
  });
});

describe("session detail cache", () => {
  it("retains completed and unfinished metadata independently on restart", () => {
    const cache = cacheWith([["/a.jsonl", 100, [record()]]]);
    const entry = cache.get("/a.jsonl")!;
    cache.set("/a.jsonl", {
      ...entry,
      details: [{ kind: "subagent", sessionId: "child", parentSessionId: "parent" }],
      tailDetails: [
        {
          kind: "compaction",
          sessionId: "parent",
          timestampMs: 123,
          beforeTokens: 167000,
          afterTokens: null,
        },
      ],
    });
    expect(decodeScanCache(encodeScanCache(cache), TEST_FORMAT_MAP)).toEqual(cache);
  });
});
