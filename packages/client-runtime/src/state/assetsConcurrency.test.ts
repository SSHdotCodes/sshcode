import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlsResult,
  type AssetResource,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { ASSET_URL_MAX_IN_FLIGHT, createAssetEnvironmentAtoms } from "./assets.ts";

/**
 * Environments whose `assets.createUrl` never answers until the test releases a call.
 * `started` receives the environment of each call as it begins, and `inFlight` counts
 * calls that have begun and not yet been released or interrupted.
 */
const makeAssetUrlHarness = Effect.fn("TestAssetUrl.makeHarness")(function* (
  environmentIds: ReadonlyArray<EnvironmentId>,
  batch?: (
    resources: ReadonlyArray<AssetResource>,
  ) => Effect.Effect<AssetCreateUrlsResult, EnvironmentAuthorizationError>,
) {
  const batches: Array<ReadonlyArray<AssetResource>> = [];
  const started = yield* Queue.unbounded<EnvironmentId>();
  const inFlight = new Map<EnvironmentId, number>();
  const maxInFlight = new Map<EnvironmentId, number>();
  const releases = new Map<EnvironmentId, Queue.Queue<void>>();
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessions = new Map<
    EnvironmentId,
    SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>
  >();
  const makeSession = (environmentId: EnvironmentId) =>
    ({
      initialConfig: Effect.succeed({ assetUrlBatches: batch !== undefined }),
      client: {
        [WS_METHODS.assetsCreateUrls]: ({
          resources,
        }: {
          resources: ReadonlyArray<AssetResource>;
        }) => Effect.suspend(() => (batches.push(resources), batch!(resources))),
        [WS_METHODS.assetsCreateUrl]: () =>
          Effect.gen(function* () {
            const now = (inFlight.get(environmentId) ?? 0) + 1;
            inFlight.set(environmentId, now);
            maxInFlight.set(environmentId, Math.max(maxInFlight.get(environmentId) ?? 0, now));
            yield* Queue.offer(started, environmentId);
            yield* Queue.take(releases.get(environmentId)!);
            return { relativeUrl: "/api/assets/token/image.png", expiresAt: 4_000_000_000_000 };
          }).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                inFlight.set(environmentId, (inFlight.get(environmentId) ?? 1) - 1),
              ),
            ),
          ),
      },
    }) as unknown as RpcSession.RpcSession;
  for (const environmentId of environmentIds) {
    releases.set(environmentId, yield* Queue.unbounded<void>());
    const session = yield* SubscriptionRef.make(Option.some(makeSession(environmentId)));
    sessions.set(environmentId, session);
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://assets.example.test",
          wsBaseUrl: "wss://assets.example.test",
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session,
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atoms = createAssetEnvironmentAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
  );
  return {
    started,
    batches,
    read: (environmentId: EnvironmentId, resource: AssetResource) =>
      AtomRegistry.getResult(registry, atoms.createUrl({ environmentId, input: { resource } }), {
        suspendOnWaiting: true,
      }),
    inFlight: (environmentId: EnvironmentId) => inFlight.get(environmentId) ?? 0,
    maxInFlight: (environmentId: EnvironmentId) => maxInFlight.get(environmentId) ?? 0,
    release: (environmentId: EnvironmentId) => Queue.offer(releases.get(environmentId)!, undefined),
    replaceSession: (environmentId: EnvironmentId) =>
      SubscriptionRef.set(sessions.get(environmentId)!, Option.some(makeSession(environmentId))),
    mountImages: (environmentId: EnvironmentId, count: number) => {
      for (let index = 0; index < count; index += 1) {
        registry.mount(
          atoms.createUrl({
            environmentId,
            input: { resource: { _tag: "attachment", attachmentId: `image-${index}` } },
          }),
        );
      }
    },
  };
});

describe("asset URL requests", () => {
  const remote = EnvironmentId.make("asset-remote");
  const other = EnvironmentId.make("asset-other");

  it.effect("keeps a thread of images from flooding one environment with requests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeAssetUrlHarness([remote]);
        const total = ASSET_URL_MAX_IN_FLIGHT * 3;
        harness.mountImages(remote, total);

        for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
          yield* Queue.take(harness.started);
        }
        expect(harness.inFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);

        // Each answer admits the next waiting request.
        for (let call = 0; call < total; call += 1) {
          yield* harness.release(remote);
          if (call < total - ASSET_URL_MAX_IN_FLIGHT) yield* Queue.take(harness.started);
        }
        expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
      }),
    ),
  );

  it.effect("limits each environment on its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeAssetUrlHarness([remote, other]);
        harness.mountImages(remote, ASSET_URL_MAX_IN_FLIGHT + 2);
        for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
          yield* Queue.take(harness.started);
        }
        harness.mountImages(other, 1);
        expect(yield* Queue.take(harness.started)).toBe(other);
        expect(harness.inFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
      }),
    ),
  );

  it.effect("frees the limit when the session behind the requests is replaced", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeAssetUrlHarness([remote]);
        harness.mountImages(remote, ASSET_URL_MAX_IN_FLIGHT * 2);
        for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
          yield* Queue.take(harness.started);
        }

        yield* harness.replaceSession(remote);
        for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
          yield* Queue.take(harness.started);
        }
        expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
      }),
    ),
  );

  const picture = (id: string): AssetResource => ({ _tag: "attachment", attachmentId: id });
  const answer = (resource: AssetResource): AssetCreateUrlsResult["answers"][number] =>
    resource._tag === "attachment" && resource.attachmentId === "gone"
      ? { _tag: "error", error: new AssetAttachmentNotFoundError({ resource }) }
      : {
          _tag: "url",
          url: {
            relativeUrl: `/api/assets/token/${resource._tag === "attachment" ? resource.attachmentId : "file"}.png`,
            expiresAt: 4_000_000_000_000,
          },
        };

  it.effect(
    "asks for a whole screen of pictures in one call, and one missing file fails alone",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeAssetUrlHarness([remote], (resources) =>
            Effect.succeed({ answers: resources.map(answer) }),
          );
          const ids = ["1", "2", "gone", "4", "5", "6", "7", "8", "9"];
          const results = yield* Effect.forEach(
            ids,
            (id) => harness.read(remote, picture(id)).pipe(Effect.result),
            { concurrency: "unbounded" },
          );
          expect(harness.batches.map((resources) => resources.length)).toEqual([ids.length]);
          expect(
            results.map((result) =>
              result._tag === "Success" ? result.success.relativeUrl : null,
            ),
          ).toEqual(ids.map((id) => (id === "gone" ? null : `/api/assets/token/${id}.png`)));
          expect(harness.maxInFlight(remote)).toBe(0);
        }),
      ),
  );

  it.effect("keeps files a session may not read apart, and asks for them one by one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeAssetUrlHarness([remote], (resources) =>
          resources.some((resource) => resource._tag === "media-file")
            ? Effect.fail(
                new EnvironmentAuthorizationError({
                  message: "denied",
                  requiredScope: "orchestration:read",
                }),
              )
            : Effect.succeed({ answers: resources.map(answer) }),
        );
        const file = (path: string): AssetResource => ({
          _tag: "media-file",
          threadId: ThreadId.make("thread"),
          path,
        });
        for (let call = 0; call < 2; call += 1) yield* harness.release(remote);
        const urls = yield* Effect.forEach(
          [picture("1"), file("/a.png"), picture("2"), file("/b.png")],
          (resource) => harness.read(remote, resource),
          { concurrency: "unbounded" },
        );
        expect(harness.batches.map((resources) => resources.map(({ _tag }) => _tag))).toEqual([
          ["attachment", "attachment"],
          ["media-file", "media-file"],
        ]);
        expect(urls.map(({ relativeUrl }) => relativeUrl)).toEqual([
          "/api/assets/token/1.png",
          "/api/assets/token/image.png",
          "/api/assets/token/2.png",
          "/api/assets/token/image.png",
        ]);
      }),
    ),
  );
});
