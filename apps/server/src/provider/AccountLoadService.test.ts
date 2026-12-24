import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type ServerProviderAccountLoad,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as AccountLoadService from "./AccountLoadService.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const model = "claude-opus-5-6";
const first = ProviderInstanceId.make("claudeAgent");
const second = ProviderInstanceId.make("claudeAgent_work");
const START = Date.parse("2026-12-23T12:00:00.000Z");

const account = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: instanceId === first ? "Max 1" : "Max 2",
  continuation: { groupKey: "claude:home:/synthetic/.claude" },
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Claude Ultra Subscription" },
  checkedAt: "2026-12-23T12:00:00.000Z",
  models: [{ slug: model, name: "Opus 5.6", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-12-23T12:00:00.000Z",
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        resetsAt: "2026-12-27T12:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ],
  },
});

/** Files in memory: the service's loops finish within the clock's tick, as disks do not. */
class Files {
  readonly all = new Map<string, { contents: string; mode: number | undefined; at: number }>();
  readonly layer = FileSystem.layerNoop({
    stat: (path) =>
      this.found(path).pipe(
        Effect.map(
          ({ contents, at }) =>
            ({
              type: "File",
              size: ByteSize.bytes(contents.length),
              mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(at))),
            }) as FileSystem.File.Info,
        ),
      ),
    readFileString: (path) => this.found(path).pipe(Effect.map(({ contents }) => contents)),
    writeFileString: (path, contents, options) =>
      Effect.map(
        Clock.currentTimeMillis,
        (at) => void this.all.set(path, { contents, mode: options?.mode, at }),
      ),
    rename: (from, to) =>
      this.found(from).pipe(
        Effect.map((file) => {
          this.all.delete(from);
          this.all.set(to, file);
        }),
      ),
  });
  private found(path: string) {
    return Effect.suspend(() => {
      const file = this.all.get(path);
      return file === undefined
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "read",
              pathOrDescriptor: path,
            }),
          )
        : Effect.succeed(file);
    });
  }
}

const harness = Effect.fnUntraced(function* (
  providers: ReadonlyArray<ServerProvider>,
  options: {
    readonly files?: Files;
    readonly at?: number;
    readonly config?: ServerConfig.ServerConfig["Service"];
  } = {},
) {
  yield* TestClock.setTime(options.at ?? START);
  const files = options.files ?? new Files();
  const configLayer = ServerConfig.layerTest("/synthetic", { prefix: "account-load-service-" });
  const config =
    options.config ?? (yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer)));
  const state = {
    providers,
    runs: [] as ReadonlyArray<ProjectionStore.LiveThreadRun>,
    reads: 0,
    published: [] as Array<ReadonlyMap<ProviderInstanceId, ServerProviderAccountLoad>>,
  };
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const loads = Context.get(
    yield* Layer.build(
      AccountLoadService.layer.pipe(
        Layer.provide(files.layer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => state.providers),
            setProviderAccountLoads: (next) => Effect.sync(() => void state.published.push(next)),
            streamChanges: Stream.fromQueue(changes),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLiveThreadRuns: () =>
              Effect.sync(() => {
                state.reads++;
                return state.runs;
              }),
          }),
        ),
      ),
    ),
    AccountLoadService.AccountLoadService,
  );
  const start = loads.pickAccount({
    current: state.providers[0]!,
    candidates: state.providers.slice(1),
    model,
    limitReached: false,
    balance: true,
    now: START,
  });
  return { state, changes, start, loads, files, config };
});

const running = (count: number, instanceId: ProviderInstanceId, waiting = 0) =>
  Array.from({ length: count + waiting }, (_, index): ProjectionStore.LiveThreadRun => ({
    threadId: ThreadId.make(`thread-${instanceId}-${index}`),
    runId: RunId.make(`run-${instanceId}-${index}`),
    modelSelection: { instanceId, model } satisfies ModelSelection,
    status: index < count ? "running" : "waiting",
  }));

it.effect("spreads thirty subagents started at once, on one read of the live runs", () =>
  Effect.gen(function* () {
    const { state, start } = yield* harness([account(first, 40), account(second, 42)]);
    yield* Effect.yieldNow;
    const reads = state.reads;
    const picks = yield* Effect.forEach(Array.from({ length: 30 }), () => start, {
      concurrency: "unbounded",
    });
    const moved = picks.filter((pick) => pick?.provider.instanceId === second);
    assert.isAtLeast(moved.length, 10);
    assert.isAtMost(moved.length, 20);
    assert.match(
      moved.at(-1)!.notice,
      /^Started on Max 2: Max 1 already has \d+ agents running\.$/,
    );
    assert.isAtMost(state.reads - reads, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("sends work past an account that others keep busy, but not one that only waits", () =>
  Effect.gen(function* () {
    const { state, start } = yield* harness([account(first, 40), account(second, 45)]);
    state.runs = running(0, first, 25);
    yield* TestClock.adjust("6 seconds");
    assert.isUndefined(yield* start);
    state.runs = running(25, first);
    yield* TestClock.adjust("6 seconds");
    assert.equal((yield* start)?.notice, "Started on Max 2: Max 1 already has 25 agents running.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("tells clients once a minute, and of a refusal at once", () =>
  Effect.gen(function* () {
    const { state, changes } = yield* harness([account(first, 40), account(second, 45)]);
    state.runs = running(8, first);
    yield* TestClock.adjust("1 minute");
    const published = state.published.length;
    assert.equal(state.published.at(-1)?.get(first)?.running, 8);
    assert.isUndefined(state.published.at(-1)?.get(second));

    // Sixty agents' worth of provider updates send nothing between the minutes.
    yield* Effect.forEach(Array.from({ length: 60 }), () => Queue.offer(changes, state.providers));
    yield* TestClock.adjust("30 seconds");
    assert.lengthOf(state.published, published);

    const refusing = {
      ...account(first, 40),
      recentFailure: {
        kind: "usage_limit",
        message: "Limit reached.",
        occurredAt: "2026-12-23T12:01:20.000Z",
        resetAt: "2026-12-23T15:00:00.000Z",
      },
    } as const;
    yield* Queue.offer(changes, [refusing, account(second, 45)]);
    yield* Queue.offer(changes, state.providers);
    yield* TestClock.adjust("1 second");
    assert.lengthOf(state.published, published + 1);
    assert.equal(state.published.at(-1)?.get(first)?.refused?.kind, "limit");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps what sessions cost for the next start, written rarely and for this user only",
  () =>
    Effect.gen(function* () {
      const reading = (at: number) => {
        const own = account(first, 40);
        return {
          ...own,
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
            windows: [{ ...own.usageLimits!.windows[0]!, recentPercentPerHour: 40 }],
          },
        };
      };
      const { state, config, files } = yield* harness([account(first, 40)]);
      const file = `${config.stateDir}/${AccountLoadService.SESSION_COSTS_FILE}`;
      state.runs = running(20, first);
      const written = new Set<string>();
      for (let minute = 1; minute <= 120; minute++) {
        if (minute % 5 === 0) state.providers = [reading(START + minute * 60_000)];
        yield* TestClock.adjust("1 minute");
        written.add(files.all.get(file)?.contents ?? "");
      }
      written.delete("");
      assert.equal(written.size, 4);
      const last = files.all.get(file)!;
      assert.equal(last.mode, 0o600);
      assert.isBelow(last.contents.length, 400);
      assert.notMatch(last.contents, /@|Max/);

      const later = START + 24 * 3_600_000;
      /** What one more session is said to cost by a server that starts with this file. */
      const startedWith = (contents: string, at = later) =>
        Effect.gen(function* () {
          const old = new Files();
          const next = yield* harness([account(first, 40)], { files: old, at });
          old.all.set(`${next.config.stateDir}/${AccountLoadService.SESSION_COSTS_FILE}`, {
            contents,
            mode: 0o600,
            at,
          });
          const again = yield* harness([account(first, 40)], {
            files: old,
            at,
            config: next.config,
          });
          again.state.runs = running(1, first);
          yield* TestClock.adjust("1 minute");
          return again.state.published.at(-1)!.get(first)!.windows[0]!.sessionPercentPerHour;
        }).pipe(Effect.scoped);
      const { contents } = last;
      assert.isAbove(yield* startedWith(contents), 1);
      // Damaged, from a build that keeps something else, from a clock ahead, or a week old.
      assert.equal(yield* startedWith(contents.slice(0, -20)), 0.5);
      assert.equal(yield* startedWith(contents.replace('"version":1', '"version":2')), 0.5);
      assert.equal(yield* startedWith(contents.replace(/"units":[\d.]+/, '"units":-3')), 0.5);
      assert.equal(yield* startedWith(contents, START), 0.5);
      assert.equal(yield* startedWith(contents, START + 9 * 24 * 3_600_000), 0.5);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
