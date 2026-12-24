/**
 * Keeps what runs on each account (see `accountLoad.ts`) and picks accounts with it. The
 * server's own picks use the live figures and count the session they send at once, so thirty
 * subagents started in one second spread out. Clients get rounded figures on the provider
 * snapshot, about once a minute and only when they moved.
 */
import type { ServerProvider } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { makeAccountLoadTracker, roundedAccountLoad } from "./accountLoad.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { preferSiblingAccount } from "./siblingAccount.ts";

const PUBLISH_INTERVAL = "1 minute";
/** A burst of picks shares one read; the picks themselves are counted without it. */
const RUNS_READ_FOR = "5 seconds";

/** What sessions cost their accounts, kept for the next start of the server. */
export const SESSION_COSTS_FILE = "account-session-costs.json";
const SAVE_COSTS_EVERY_MS = 30 * 60_000;
/** Older costs say little about how the accounts are used now. */
const COSTS_KEPT_MS = 7 * 24 * 60 * 60_000;
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const SessionCostsJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    savedAt: Schema.Finite,
    accounts: Schema.Record(
      Schema.String,
      Schema.Record(
        Schema.String,
        Schema.Struct({ readAt: Schema.Finite, points: Amount, units: Amount }),
      ),
    ),
  }),
);
const decodeSessionCosts = Schema.decodeUnknownEffect(SessionCostsJson);
const encodeSessionCosts = Schema.encodeEffect(SessionCostsJson);

type SiblingPick = Parameters<typeof preferSiblingAccount>[0];

export class AccountLoadService extends Context.Service<
  AccountLoadService,
  {
    /** `preferSiblingAccount` with what runs on each account now. Counts the session as started. */
    readonly pickAccount: (
      input: SiblingPick,
    ) => Effect.Effect<ReturnType<typeof preferSiblingAccount>>;
  }
>()("t3/provider/AccountLoadService") {}

/** The pick with live load where the server keeps it, else by the readings alone. */
export const pickAccount = (
  service: Option.Option<AccountLoadService["Service"]>,
  input: SiblingPick,
) =>
  Option.isSome(service)
    ? service.value.pickAccount(input)
    : Effect.sync(() => preferSiblingAccount(input));

export const layer = Layer.effect(
  AccountLoadService,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const startedAt = yield* Clock.currentTimeMillis;
    /** Readable by this user only, and never half written. */
    const writePrivately = (file: string, contents: string) =>
      fs
        .writeFileString(`${file}.tmp`, contents, { mode: 0o600 })
        .pipe(Effect.andThen(fs.rename(`${file}.tmp`, file)));

    const costsFile = path.join(config.stateDir, SESSION_COSTS_FILE);
    const savedCosts = yield* fs.readFileString(costsFile).pipe(
      Effect.flatMap(decodeSessionCosts),
      Effect.map(({ savedAt, accounts }) =>
        savedAt <= startedAt && startedAt - savedAt < COSTS_KEPT_MS ? { savedAt, accounts } : null,
      ),
      // None yet, damaged, or from another build: the plan's usual figures are the start.
      Effect.orElseSucceed(() => null),
    );
    const tracker = makeAccountLoadTracker(startedAt, savedCosts?.accounts);
    let costsSavedAt = savedCosts?.savedAt ?? 0;
    const saveCosts = Effect.gen(function* () {
      const savedAt = yield* Clock.currentTimeMillis;
      const accounts = tracker.learnedCosts();
      if (savedAt - costsSavedAt < SAVE_COSTS_EVERY_MS || Object.keys(accounts).length === 0)
        return;
      costsSavedAt = savedAt;
      yield* writePrivately(
        costsFile,
        yield* encodeSessionCosts({ version: 1, savedAt, accounts }),
      );
    }).pipe(Effect.ignore({ log: "Debug" }));

    const readRuns = Effect.gen(function* () {
      const runs = yield* projections.getLiveThreadRuns();
      tracker.running(
        runs.flatMap(({ runId, status, modelSelection: { instanceId, model } }) =>
          // A run waiting for the user uses nothing.
          status === "waiting" ? [] : [{ runId, instanceId, model }],
        ),
        yield* Clock.currentTimeMillis,
      );
      // The last known runs are still a better guide than none.
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not read live runs", cause)));
    const recentRuns = yield* Effect.cachedWithTTL(readRuns, RUNS_READ_FOR);

    const publish = Effect.fnUntraced(function* (providers: ReadonlyArray<ServerProvider>) {
      const now = yield* Clock.currentTimeMillis;
      yield* registry.setProviderAccountLoads(
        new Map(
          providers.flatMap((provider) => {
            const load = tracker.loadOf(provider, now);
            return load === undefined ? [] : [[provider.instanceId, roundedAccountLoad(load)]];
          }),
        ),
      );
    });

    yield* forkParked(
      Effect.gen(function* () {
        yield* recentRuns;
        const providers = yield* registry.getProviders;
        tracker.observe(providers, yield* Clock.currentTimeMillis);
        yield* publish(providers);
        yield* saveCosts;
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not publish account load", cause)),
        Effect.repeat(Schedule.spaced(PUBLISH_INTERVAL)),
      ),
    );
    // A refusal can be gone from the snapshot seconds later, when other work on the account
    // answers, and new sessions everywhere should know of it at once.
    yield* forkParked(
      registry.streamChanges.pipe(
        Stream.runForEach((providers) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              tracker.observe(providers, now) ? publish(providers) : Effect.void,
            ),
          ),
        ),
        Effect.catchCause((cause) => Effect.logWarning("Account load stopped following", cause)),
      ),
    );

    return AccountLoadService.of({
      pickAccount: (input) =>
        Effect.gen(function* () {
          if (input.balance) yield* recentRuns;
          const now = yield* Clock.currentTimeMillis;
          const withLoad = (provider: ServerProvider) => tracker.withLoad(provider, now);
          const picked = preferSiblingAccount({
            ...input,
            current: withLoad(input.current),
            candidates: input.candidates.map(withLoad),
          });
          // No other fiber runs between the pick and its count, so a burst spreads.
          const provider = picked?.provider ?? input.current;
          tracker.starting(provider.instanceId, input.model, now);
          return picked;
        }),
    });
  }),
);
