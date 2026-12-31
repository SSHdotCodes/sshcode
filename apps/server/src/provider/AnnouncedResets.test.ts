import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as XPostReader from "../xPost/XPostReader.ts";
import * as AnnouncedResets from "./AnnouncedResets.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const codex = ProviderDriverKind.make("codex");
const START = Date.parse("2026-12-29T01:30:00.000Z");
const TOMORROW = {
  by: "2026-12-30T07:59:00.000Z",
  saidAt: "2026-12-29T00:58:00.000Z",
  url: "https://x.com/OpenAI/status/1234567890123456789",
};

const account = (window: Partial<ServerProviderUsageWindow> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: codex,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-29T01:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-12-29T01:00:00.000Z",
    windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50, ...window }],
  },
});

const codexThatFinds = (
  instanceId: ProviderInstanceId,
  link: string,
  prompts: string[],
  search?: NonNullable<ProviderTextGeneration["findLinks"]>,
) => {
  const textGeneration: Partial<ProviderTextGeneration> = {
    findLinks:
      search ??
      (({ prompt, modelSelection }) =>
        Effect.sync(() => {
          expect(modelSelection).toEqual({ instanceId, model: "gpt-6-luna" });
          prompts.push(prompt);
          return { links: [link] };
        })),
  };
  return { instanceId, textGeneration } as ProviderInstanceRegistry.ConfiguredProviderInstance;
};

/** Test settings that tell about their changes, as the real ones do. */
const changingSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const changes = yield* PubSub.unbounded<ServerSettingsValues>();
  return ServerSettings.ServerSettingsService.of({
    ...settings,
    updateSettings: (...args) =>
      settings.updateSettings(...args).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

/** Lets the watcher hear of a change and look. */
const settle = TestClock.adjust("1 second").pipe(Effect.repeat({ times: 3 }));

const run = <A, E>(
  input: {
    readonly watch?: boolean;
    readonly provider?: ServerProvider;
    readonly unread?: boolean;
    readonly post?: string;
    readonly onFailure?: (at: string | undefined) => void;
    readonly search?: NonNullable<ProviderTextGeneration["findLinks"]>;
  },
  body: (
    searches: ReadonlyArray<string>,
  ) => Effect.Effect<A, E, ServerSettings.ServerSettingsService>,
) => {
  const searches: string[] = [];
  return Effect.gen(function* () {
    yield* TestClock.setTime(START);
    return yield* body(searches).pipe(
      Effect.provide(
        AnnouncedResets.layer.pipe(
          // Real file work would outlast the test clock's hours.
          Layer.provide(FileSystem.layerNoop({ makeDirectory: () => Effect.void })),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.effect(ServerSettings.ServerSettingsService, changingSettings).pipe(
                Layer.provide(
                  ServerSettings.layerTest({ watchAnnouncedResets: input.watch ?? true }),
                ),
              ),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([input.provider ?? account()]),
                setAnnouncedResetCheckFailure: (at) => Effect.sync(() => input.onFailure?.(at)),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: (instanceId) =>
                  Effect.succeed(codexThatFinds(instanceId, TOMORROW.url, searches, input.search)),
              }),
              Layer.mock(XPostReader.XPostReader)({
                read: ({ url }) => {
                  expect(url).toBe(TOMORROW.url);
                  return input.unread
                    ? Effect.fail(new XPostReader.XPostReadError({ reason: "unavailable" }))
                    : Effect.succeed({
                        author: { name: "OpenAI", handle: "OpenAI" },
                        createdAt: TOMORROW.saidAt,
                        text: input.post ?? "We will reset Codex limits again tomorrow",
                        url,
                        source: "syndication",
                        limits: "",
                      });
                },
              }),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-announced-" }),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });
};

const saved = Effect.gen(function* () {
  yield* settle;
  return (yield* (yield* ServerSettings.ServerSettingsService).getSettings).announcedResets[codex];
});

it.effect("finds the post that announces a Codex reset", () =>
  run({}, (searches) =>
    Effect.gen(function* () {
      expect(yield* saved).toEqual(TOMORROW);
      expect(searches).toHaveLength(1);
      // Their evening of the 28th, though it is the 29th in UTC.
      expect(searches[0]).toContain("Today is December 28, 2026.");
      expect(searches[0]).toContain("since December 26, 2026?");
    }),
  ),
);

it.effect("searches only when told to, and not while one is on its way or nothing is left", () =>
  Effect.gen(function* () {
    for (const input of [
      { watch: false },
      { provider: account({ announcedResetAt: TOMORROW.by }) },
      { provider: account({ usedPercent: 98 }) },
      { provider: { ...account(), enabled: false } },
    ])
      yield* run(input, (searches) =>
        Effect.gen(function* () {
          expect(yield* saved).toBeUndefined();
          expect(searches).toEqual([]);
        }),
      );
  }),
);

it.effect("looks as soon as it is switched on, then hourly by day until it is switched off", () =>
  run({ watch: false, unread: true }, (searches) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* TestClock.adjust("2 hours");
      expect(searches).toEqual([]);

      yield* settings.updateSettings({ watchAnnouncedResets: true });
      yield* settle;
      expect(searches).toHaveLength(1);
      // Another setting changing is no reason to look again.
      yield* settings.updateSettings({ announcedResets: {} });
      yield* TestClock.adjust("3 hours");
      expect(searches).toHaveLength(4);
      // From half past ten in California: nobody posts one before the morning.
      yield* TestClock.adjust("8 hours");
      expect(searches).toHaveLength(4);
      yield* TestClock.adjust("2 hours");
      expect(searches.length).toBeGreaterThan(4);

      const looks = searches.length;
      yield* settings.updateSettings({ watchAnnouncedResets: false });
      yield* TestClock.adjust("6 hours");
      expect(searches).toHaveLength(looks);
    }),
  ),
);

it.effect("keeps the user's word over an older post, also when they take a reset back", () =>
  run({}, (searches) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      expect(yield* saved).toEqual(TOMORROW);
      const saidAt = "2026-12-29T01:31:00.000Z";
      yield* settings.updateSettings({
        announcedResets: { [codex]: { by: saidAt, saidAt, url: TOMORROW.url } },
      });
      const back = yield* saved;
      expect(back).toMatchObject({ url: TOMORROW.url });
      expect(back?.by).toBe(back?.saidAt);
      yield* TestClock.adjust("3 hours");
      expect(searches.length).toBeGreaterThan(1);
      expect(yield* saved).toEqual(back);

      yield* settings.updateSettings({
        announcedResets: { [codex]: { by: "2026-12-29T12:00:00.000Z", saidAt } },
      });
      expect(yield* saved).toMatchObject({ by: "2026-12-29T12:00:00.000Z" });
      expect((yield* saved)?.url).toBeUndefined();
    }),
  ),
);

it.effect("ignores an announcement about another product", () =>
  run({ post: "We will reset image limits tomorrow" }, () =>
    Effect.gen(function* () {
      expect(yield* saved).toBeUndefined();
    }),
  ),
);

it.effect("a failed lookup or unreadable post is reported until an empty search succeeds", () => {
  let attempt = 0;
  const first = Deferred.makeUnsafe<void>();
  let failedAt: string | undefined;
  return run(
    {
      unread: true,
      onFailure: (at) => {
        failedAt = at;
        Deferred.doneUnsafe(first, Effect.void);
      },
      search: () => {
        attempt++;
        if (attempt === 1) return Effect.die("offline");
        return Effect.succeed({ links: attempt === 2 ? [TOMORROW.url] : [] });
      },
    },
    () =>
      Effect.gen(function* () {
        yield* Deferred.await(first);
        expect(failedAt).toBe("2026-12-29T01:30:00.000Z");
        yield* TestClock.adjust("1 hour");
        expect(failedAt).toBe("2026-12-29T02:30:00.000Z");
        yield* TestClock.adjust("1 hour");
        expect(attempt).toBe(3);
        expect(failedAt).toBeUndefined();
      }),
  );
});
