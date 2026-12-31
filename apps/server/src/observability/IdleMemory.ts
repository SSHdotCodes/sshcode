// @effect-diagnostics nodeBuiltinImport:off - V8 flags and the loop's utilization have no Effect equivalent.
import * as NodeModule from "node:module";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeV8 from "node:v8";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const CHECK_INTERVAL = Duration.seconds(30);
/** Share of the last interval the main thread may have worked for the server to count as quiet. */
const QUIET_UTILIZATION = 0.25;
/** Less regrowth than this is not worth a collection. */
const MIN_GROWTH_BYTES = 64 * 1024 * 1024;
/** One round costs about half a second of CPU per collection, mostly on V8's helper threads. */
const MIN_SPACING = Duration.minutes(5);
/** Dropped data does not show as growth, so look now and then without any. */
const LONGEST_SPACING = Duration.minutes(15);
/** Time for one collection, up to half a second of work in steps on a loaded computer. */
const COLLECTION_TIME = Duration.seconds(2);
/** Each collection moves some 50 MB together, so a busy day's gaps take several. */
const MAX_COLLECTIONS = 16;
/** A round ends after two collections in a row that returned less. */
const MIN_GAIN_BYTES = 32 * 1024 * 1024;
/** Collections count as work too, so a round goes on up to this share. */
const WORK_UTILIZATION = 0.6;

export interface IdleMemoryHost {
  /** The main thread's share of work since the last call, and what the process holds. */
  readonly sample: Effect.Effect<{
    readonly utilization: number;
    readonly rssBytes: number;
    /** V8's part, with the pages it emptied and keeps. */
    readonly heapBytes: number;
    readonly usedHeapBytes: number;
  }>;
  /** Lets V8 collect to save memory while true. */
  readonly setCollecting: (on: boolean) => Effect.Effect<void>;
  /** Starts one collection and does not wait for it. */
  readonly startCollection: Effect.Effect<unknown>;
  /** Returns memory freed by native code. */
  readonly trimNative: Effect.Effect<void>;
}

/**
 * Gives memory back while the server is quiet. V8 has an idle collector for
 * this, but it waits for the allocation rate to drop to almost nothing, which
 * timers and open windows hold up, and after one run it sleeps until something
 * else collects: a server that let go of 400 MB of usage kept all of it. One
 * collection frees that but leaves the half-empty pages, and moving everything
 * together at once stops the server for half a second. So a round is a series of
 * ordinary collections, each a pause of some 15 ms. glibc keeps freed memory too.
 * Under heavy work nothing happens here: V8 would fill the pages again within a minute.
 */
export const layerWith = (host: IdleMemoryHost) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const collect = Effect.gen(function* () {
        let { heapBytes } = yield* host.sample;
        let withoutGain = 0;
        for (let count = 0; count < MAX_COLLECTIONS && withoutGain < 2; count += 1) {
          yield* host.startCollection;
          yield* Effect.sleep(COLLECTION_TIME);
          const next = yield* host.sample;
          if (next.utilization > WORK_UTILIZATION) return;
          withoutGain = heapBytes - next.heapBytes < MIN_GAIN_BYTES ? withoutGain + 1 : 0;
          heapBytes = next.heapBytes;
        }
      });
      let lowestBytes = 0;
      /** What the process held besides objects after the last round. */
      let unusedBytes = Number.POSITIVE_INFINITY;
      let lastRoundAt = Number.NEGATIVE_INFINITY;
      const check = Effect.gen(function* () {
        const { utilization, rssBytes, usedHeapBytes } = yield* host.sample;
        lowestBytes = Math.min(lowestBytes, rssBytes);
        if (utilization > QUIET_UTILIZATION) return;
        const now = yield* Clock.currentTimeMillis;
        const grown =
          rssBytes >= lowestBytes + MIN_GROWTH_BYTES ||
          rssBytes - usedHeapBytes >= unusedBytes + MIN_GROWTH_BYTES;
        if (now - lastRoundAt < Duration.toMillis(grown ? MIN_SPACING : LONGEST_SPACING)) return;
        lastRoundAt = now;
        yield* Effect.acquireUseRelease(
          host.setCollecting(true),
          () => collect,
          () => host.setCollecting(false),
        );
        yield* host.trimNative;
        const after = yield* host.sample;
        lowestBytes = after.rssBytes;
        unusedBytes = after.rssBytes - after.usedHeapBytes;
        yield* Effect.logDebug("Idle memory returned.", {
          beforeMb: Math.round(rssBytes / 1024 / 1024),
          afterMb: Math.round(lowestBytes / 1024 / 1024),
        });
      });
      yield* Effect.sleep(CHECK_INTERVAL).pipe(
        Effect.andThen(check),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  );

/** The part of ffi-rs used here. It is fff-node's dependency, so its types do not resolve from here. */
interface FfiRs {
  readonly DataType: { readonly I32: number; readonly U64: number };
  readonly open: (library: { readonly library: string; readonly path: string }) => void;
  readonly load: (call: {
    readonly library: string;
    readonly funcName: string;
    readonly retType: number;
    readonly paramsType: ReadonlyArray<number>;
    readonly paramsValue: ReadonlyArray<unknown>;
    readonly runInNewThread: true;
  }) => Promise<unknown>;
}

/**
 * `malloc_trim` through ffi-rs, which ships with the server for file search.
 * It sits beside fff-node, not beside this package, in an unpackaged build.
 * Undefined where either is missing, such as a system without glibc.
 */
const loadMallocTrim = (): (() => Promise<unknown>) | undefined => {
  try {
    const fff = NodeModule.createRequire(import.meta.url).resolve("@ff-labs/fff-node");
    const { DataType, load, open } = NodeModule.createRequire(fff)("ffi-rs") as FfiRs;
    open({ library: "glibc", path: "libc.so.6" });
    return () =>
      load({
        library: "glibc",
        funcName: "malloc_trim",
        retType: DataType.I32,
        paramsType: [DataType.U64],
        paramsValue: [0],
        runInNewThread: true,
      });
  } catch {
    return undefined;
  }
};

export const makeNodeHost = (platform: NodeJS.Platform): IdleMemoryHost => {
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let mallocTrim: ReturnType<typeof loadMallocTrim> | null =
    platform === "linux" ? null : undefined;
  return {
    sample: Effect.sync(() => {
      const next = NodePerfHooks.performance.eventLoopUtilization();
      const { utilization } = NodePerfHooks.performance.eventLoopUtilization(next, elu);
      elu = next;
      const heap = NodeV8.getHeapStatistics();
      return {
        utilization,
        rssBytes: process.memoryUsage.rss(),
        heapBytes: heap.total_heap_size,
        usedHeapBytes: heap.used_heap_size,
      };
    }),
    // Set while running, `optimize-for-size` only makes V8 treat the process as
    // one that should save memory, so its idle collector runs, in small steps.
    // Compiled code stays as it is. `memory-saver-mode` says the same but cannot
    // be set back to its default, which would invalidate Node's compile cache.
    // Never lower `memory-reducer-gc-count` here to save the idle collector's second run: V8
    // compares the runs it has started with it and ends the process when there are more.
    setCollecting: (on) =>
      Effect.sync(() =>
        NodeV8.setFlagsFromString(on ? "--optimize-for-size" : "--no-optimize-for-size"),
      ),
    // V8 starts to mark once buffers outside its heap have grown by 64 MB. Nothing writes to this
    // one, so it never takes real memory. Returned, because the bundler leaves out an unused one.
    startCollection: Effect.sync((): unknown => new ArrayBuffer(65 * 1024 * 1024)),
    trimNative: Effect.promise(async () => {
      if (mallocTrim === null) mallocTrim = loadMallocTrim();
      await mallocTrim?.().catch(() => undefined);
    }),
  };
};

/** Measured on Linux with Node and on a Mac with the desktop app's Electron, so only there. */
export const layer = Layer.unwrap(
  Effect.map(HostProcess.Platform, (platform) =>
    platform === "linux" || platform === "darwin" ? layerWith(makeNodeHost(platform)) : Layer.empty,
  ),
);
