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
/** One round costs about a second of CPU, mostly on V8's helper threads. */
const MIN_SPACING = Duration.minutes(5);
/** V8's reducer wakes every 8 s. What it started then finishes by itself; longer only adds collections. */
const COLLECT_WINDOW = Duration.seconds(10);

export interface IdleMemoryHost {
  /** The main thread's share of work since the last call, and the process's memory now. */
  readonly sample: Effect.Effect<{ readonly utilization: number; readonly rssBytes: number }>;
  /** Lets V8 collect to save memory while true. */
  readonly setCollecting: (on: boolean) => Effect.Effect<void>;
  /** Returns memory freed by native code. */
  readonly trimNative: Effect.Effect<void>;
}

/**
 * Gives memory back while the server is quiet. V8 has an idle collector for
 * this, but it waits for the allocation rate to drop to almost nothing, which
 * timers and open windows hold up: after a busy spell a server kept about
 * 300 MB of empty pages, often for minutes. glibc keeps freed memory too.
 */
export const layerWith = (host: IdleMemoryHost) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      let lowestBytes = 0;
      let lastRoundAt = Number.NEGATIVE_INFINITY;
      const check = Effect.gen(function* () {
        const { utilization, rssBytes } = yield* host.sample;
        lowestBytes = Math.min(lowestBytes, rssBytes);
        if (utilization > QUIET_UTILIZATION || rssBytes < lowestBytes + MIN_GROWTH_BYTES) return;
        const now = yield* Clock.currentTimeMillis;
        if (now - lastRoundAt < Duration.toMillis(MIN_SPACING)) return;
        lastRoundAt = now;
        yield* Effect.acquireUseRelease(
          host.setCollecting(true),
          () => Effect.sleep(COLLECT_WINDOW),
          () => host.setCollecting(false),
        );
        yield* host.trimNative;
        lowestBytes = (yield* host.sample).rssBytes;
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

const makeNodeHost = (): IdleMemoryHost => {
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let mallocTrim: ReturnType<typeof loadMallocTrim> | null = null;
  return {
    sample: Effect.sync(() => {
      const next = NodePerfHooks.performance.eventLoopUtilization();
      const { utilization } = NodePerfHooks.performance.eventLoopUtilization(next, elu);
      elu = next;
      return { utilization, rssBytes: process.memoryUsage.rss() };
    }),
    // Set while running, `optimize-for-size` only makes V8 treat the process as
    // one that should save memory, so its idle collector runs, in small steps.
    // Compiled code stays as it is. `memory-saver-mode` says the same but cannot
    // be set back to its default, which would invalidate Node's compile cache.
    // The usual second collection of a round pauses as long and finds nothing.
    setCollecting: (on) =>
      Effect.sync(() => {
        NodeV8.setFlagsFromString(`--memory-reducer-gc-count=${on ? 1 : 2}`);
        NodeV8.setFlagsFromString(on ? "--optimize-for-size" : "--no-optimize-for-size");
      }),
    trimNative: Effect.promise(async () => {
      if (mallocTrim === null) mallocTrim = loadMallocTrim();
      await mallocTrim?.().catch(() => undefined);
    }),
  };
};

/** Linux only: measured there, and other systems run another V8 or allocator. */
export const layer = Layer.unwrap(
  Effect.map(HostProcess.Platform, (platform) =>
    platform === "linux" ? layerWith(makeNodeHost()) : Layer.empty,
  ),
);
