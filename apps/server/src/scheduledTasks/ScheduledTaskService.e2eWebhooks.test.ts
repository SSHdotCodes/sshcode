// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac or createHash.
import * as NodeCrypto from "node:crypto";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ScheduledTaskState from "./ScheduledTaskState.ts";
import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";
import * as WebhookRoute from "./webhookRoute.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

type RequireMode = "on" | "off" | "locked";
type LaunchInput = ThreadLaunchService.ThreadLaunchInput;

const SECRET = "e7b-webhook-secret";
const BODY_JSON = JSON.stringify({
  action: "opened",
  pull_request: { url: "https://github.com/org/repo/pull/99" },
});
const BODY_BYTES = new TextEncoder().encode(BODY_JSON);

const hmacHex = (body: Uint8Array, secret = SECRET) =>
  NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");

const hmacBase64 = (body: Uint8Array, secret = SECRET) =>
  NodeCrypto.createHmac("sha256", secret).update(body).digest("base64");

const expectedSigKey = (taskId: string, body: Uint8Array, secret = SECRET) => {
  const mac = NodeCrypto.createHmac("sha256", secret).update(body).digest();
  const hash = NodeCrypto.createHash("sha256");
  hash.update("t3-hook/1", "utf8");
  hash.update(Uint8Array.of(0));
  hash.update(taskId, "utf8");
  hash.update(Uint8Array.of(0));
  hash.update(mac);
  hash.update(body);
  return `sig:${hash.digest("hex")}`;
};

const webhookTaskInput = (overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:e7b-hook",
    title: "E7b Hook",
    prompt: "PR: {{body.pull_request.url}}",
    enabled: true,
    schedule: { type: "webhook" },
    projectId: "project-e7b",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

const signedSchedule = (overrides: Record<string, unknown> = {}) => ({
  type: "webhook",
  signature: {
    header: "x-hub-signature-256",
    encoding: "hex",
    prefix: "sha256=",
    secret: SECRET,
  },
  ...overrides,
});

const requestFor = (
  task: { readonly id: string; readonly webhook?: { readonly path: string } | undefined },
  overrides: Partial<ScheduledTaskService.WebhookTriggerRequest> = {},
): ScheduledTaskService.WebhookTriggerRequest => ({
  hookId: task.id,
  token: task.webhook?.path.split("/").at(-1) ?? "",
  method: "POST",
  path: `/api/hooks/${task.id}`,
  query: "",
  headers: {
    "content-type": "application/json",
    "x-hub-signature-256": `sha256=${hmacHex(overrides.body ?? BODY_BYTES)}`,
  },
  body: BODY_BYTES,
  bodyText: BODY_JSON,
  ...overrides,
});

const withE7bService = <A, E>(
  body: (ctx: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly launches: Queue.Queue<LaunchInput>;
    readonly sql: SqlClient.SqlClient;
    readonly setRequire: (mode: RequireMode) => Effect.Effect<void>;
    readonly state: ScheduledTaskState.ScheduledTaskState["Service"];
    readonly poll: Effect.Effect<void>;
    /** The next server on the same files, once it looked at what the last one left. */
    readonly restart: Effect.Effect<ScheduledTaskService.ScheduledTaskService["Service"]>;
  }) => Effect.Effect<A, E, never>,
  options: {
    readonly require?: RequireMode;
    readonly gate?: Deferred.Deferred<void>;
    readonly onDeliveriesDrained?: Deferred.Deferred<void>;
    readonly onDeliveryAppended?: Effect.Effect<void>;
    readonly launch?: ThreadLaunchService.ThreadLaunchService["Service"]["launch"];
    /** Where the first server is killed while it saves a delivery. */
    readonly killed?: { readonly at: "before" | "after"; readonly there: Deferred.Deferred<void> };
  } = {},
) =>
  Effect.gen(function* () {
    const requireRef = yield* Ref.make<RequireMode>(options.require ?? "on");
    const launches = yield* Queue.unbounded<LaunchInput>();
    const launchImpl: ThreadLaunchService.ThreadLaunchService["Service"]["launch"] =
      options.launch ??
      ((input) =>
        Queue.offer(launches, input).pipe(
          Effect.andThen(options.gate ? Deferred.await(options.gate) : Effect.void),
          Effect.as({ threadId: ThreadId.make("thread-e7b"), resumed: false } as never),
        ));
    const state = yield* ScheduledTaskState.ScheduledTaskState;
    const drained = options.onDeliveriesDrained;
    const polls: Effect.Effect<void>[] = [];
    let starts = 0;
    const layerDependencies = Layer.mergeAll(
      Layer.succeed(ScheduledTaskState.ScheduledTaskState, {
        ...state,
        update: (f) => {
          let removedLast = false;
          const { killed } = options;
          if (killed !== undefined && starts === 1)
            return Effect.gen(function* () {
              const before = yield* state.read;
              if (f(before).deliveries.length <= before.deliveries.length)
                return yield* state.update(f);
              if (killed.at === "after") yield* state.update(f);
              yield* Deferred.succeed(killed.there, undefined);
              return yield* Effect.never;
            });
          let appended = false;
          return state
            .update((previous) => {
              const next = f(previous);
              appended = next.deliveries.length > previous.deliveries.length;
              removedLast = previous.deliveries.length > 0 && next.deliveries.length === 0;
              return next;
            })
            .pipe(
              Effect.tap(() =>
                appended && options.onDeliveryAppended ? options.onDeliveryAppended : Effect.void,
              ),
              Effect.tap(() =>
                removedLast && drained ? Deferred.succeed(drained, undefined) : Effect.void,
              ),
            );
        },
      }),
      NodePlatformCrypto.layer,
      Layer.mock(Scheduler.Scheduler)({
        register: <E, R>(_name: string, poll: Effect.Effect<void, E, R>) =>
          Effect.contextWith((context: Context.Context<R>) =>
            Effect.sync(() => {
              polls.push(poll.pipe(Effect.ignore, Effect.provideContext(context)));
            }),
          ),
      }),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({
        requireState: Ref.get(requireRef),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({ launch: launchImpl }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const sql = yield* SqlClient.SqlClient;
    const start = Effect.suspend(() => {
      starts += 1;
      return Layer.build(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies)));
    }).pipe(Effect.map(Context.get(ScheduledTaskService.ScheduledTaskService)));
    const context = yield* Effect.context<Effect.Services<typeof start>>();
    return yield* body({
      service: yield* start,
      launches,
      sql,
      state,
      poll: Effect.suspend(() => polls.at(-1)!),
      setRequire: (mode) => Ref.set(requireRef, mode),
      restart: start.pipe(
        Effect.tap(() => polls.at(-1)!),
        Effect.provideContext(context),
        Effect.orDie,
      ),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  );

describe("E7b webhooks negative tests", () => {
  // Attack: relay or forged-local caller drives an unsigned hook while require is on or locked,
  // across POST, GET, PUT, and PATCH on the main port.
  it.effect(
    "refuses unsigned hooks with 403 signature_required across POST/GET/PUT/PATCH and forged-local Host while require is on or locked",
    () =>
      withE7bService(({ service, launches, sql, setRequire }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          const { handler, dispose } = HttpRouter.toWebHandler(
            HttpApiBuilder.layer(WebhookTestApi).pipe(
              Layer.provide(WebhookRoute.layer),
              Layer.provide(RelayDeliveryProof.layer),
              Layer.provide(Layer.succeed(ScheduledTaskService.ScheduledTaskService, service)),
              Layer.provide(
                Layer.mock(ServerSecretStore.ServerSecretStore)({
                  get: () => Effect.succeed(Option.none()),
                }),
              ),
              Layer.provide(
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-e7b")),
                }),
              ),
              Layer.provide(
                HttpPlatform.layer.pipe(
                  Layer.provideMerge(NodeServices.layer),
                  Layer.provideMerge(Etag.layerWeak),
                ),
              ),
              Layer.provide(NodeServices.layer),
            ),
            { disableLogger: true },
          );

          try {
            const path = task.webhook!.path;
            for (const mode of ["on", "locked"] as const) {
              yield* setRequire(mode);
              for (const method of ["POST", "PUT", "PATCH", "GET"] as const) {
                const response = yield* Effect.promise(() =>
                  handler(
                    new Request(`http://127.0.0.1:3773${path}`, {
                      method,
                      headers: {
                        host: "127.0.0.1:3773",
                        ...(method === "GET" ? {} : { "content-type": "application/json" }),
                      },
                      ...(method === "GET" ? {} : { body: BODY_JSON }),
                    }),
                  ),
                );
                assert.equal(response.status, 403, `${mode} ${method} must be 403`);
                assert.equal(
                  response.headers.get("x-t3-hook-outcome"),
                  "signature_required",
                  `${mode} ${method} outcome header`,
                );
                const payload = yield* Effect.promise(() => response.json());
                assert.deepEqual(payload, { error: "signature_required" });
              }
            }
          } finally {
            yield* Effect.promise(() => dispose());
          }

          assert.equal(yield* Queue.size(launches), 0);
          const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
          assert.equal(deliveries.length, 8);
          assert.isTrue(deliveries.every((d) => d.outcome === "rejected_signature"));
          const claimRows = yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
          assert.equal(claimRows.length, 0);
        }),
      ),
  );

  // Attack: relay replays one captured signed webhook by varying hex case, prefix case,
  // whitespace, relay delivery id, or stripping proof / forging local headers.
  it.effect(
    "deduplicates signature case, prefix, whitespace, and relay-id variants to a single sig: key and one turn",
    () =>
      withE7bService(({ service, launches, sql }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({ schedule: signedSchedule() }),
          );
          const hex = hmacHex(BODY_BYTES);
          const first = yield* service.triggerWebhook(
            requestFor(task, {
              relayDeliveryId: "relay-1",
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${hex}`,
              },
            }),
          );
          assert.equal(first._tag, "accepted");
          assert.equal(first._tag === "accepted" ? first.outcome : "", "accepted");
          const expectedKey = expectedSigKey(task.id, BODY_BYTES);
          assert.equal(
            first._tag === "accepted" ? first.deliveryId : "",
            `delivery:${expectedKey}`,
          );

          const variants: ReadonlyArray<Partial<ScheduledTaskService.WebhookTriggerRequest>> = [
            // Upper-cased hex digest
            {
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${hex.toUpperCase()}`,
              },
            },
            // Upper-cased prefix SHA256=
            {
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `SHA256=${hex}`,
              },
            },
            // Trailing and leading whitespace
            {
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `  sha256=${hex}  \t`,
              },
            },
            // Brand new relay delivery id + different method
            {
              method: "PUT",
              relayDeliveryId: "relay-2",
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${hex}`,
              },
            },
            // Direct / forged-local with no relay proof
            {
              headers: {
                host: "127.0.0.1:3773",
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${hex}`,
              },
            },
          ];

          for (const variant of variants) {
            const replay = yield* service.triggerWebhook(requestFor(task, variant));
            assert.equal(replay._tag, "accepted");
            assert.equal(replay._tag === "accepted" ? replay.outcome : "", "duplicate");
          }

          yield* Queue.take(launches);
          assert.equal(yield* Queue.size(launches), 0);

          const claims = yield* sql<{ relay_delivery_id: string; task_id: string }>`
            SELECT relay_delivery_id, task_id FROM scheduled_task_webhook_relay_deliveries
          `;
          assert.deepEqual(claims, [{ relay_delivery_id: expectedKey, task_id: task.id }]);
        }),
      ),
  );

  // Attack: relay supplies forged/stale receivedAt to manipulate age decisions or log timestamps.
  it.effect("ignores relay receivedAt and maxDeliveryAgeMinutes while require is on", () =>
    withE7bService(({ service, launches }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00.000Z"));
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: signedSchedule({ maxDeliveryAgeMinutes: 5 }),
          }),
        );
        const staleRelayTime = "2026-11-29T08:00:00.000Z";
        const result = yield* service.triggerWebhook(
          requestFor(task, {
            relayDeliveryId: "relay-stale",
            receivedAt: staleRelayTime,
          }),
        );
        assert.equal(result._tag, "accepted");
        assert.equal(result._tag === "accepted" ? result.outcome : "", "accepted");
        yield* Queue.take(launches);
        const [logged] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
        assert.equal(logged?.receivedAt, "2026-11-29T12:00:00.000Z");
      }),
    ),
  );

  // Attack: concurrent duplicate arrives while the first delivery is still dispatching (in-flight).
  it.effect("refuses a replay while the first delivery is still dispatching", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* withE7bService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({ schedule: signedSchedule() }),
            );
            const first = yield* service.triggerWebhook(requestFor(task));
            assert.equal(first._tag, "accepted");
            assert.equal(first._tag === "accepted" ? first.outcome : "", "accepted");
            // Wait until the first dispatch has entered launch and is blocked on gate.
            yield* Queue.take(launches);

            const replay = yield* service.triggerWebhook(requestFor(task));
            assert.equal(replay._tag, "accepted");
            assert.equal(replay._tag === "accepted" ? replay.outcome : "", "duplicate");

            yield* Deferred.succeed(gate, undefined);
            yield* service.subscribeList().pipe(
              Stream.filter(({ tasks }) => tasks[0]?.runCount === 1),
              Stream.runHead,
            );
            assert.equal(yield* Queue.size(launches), 0);
          }),
        { gate },
      );
    }),
  );

  // Attack: replay arrives after a server restart while the first delivery is still pending recovery.
  it.effect("refuses a replay after restart while the first delivery is still pending", () =>
    Effect.gen(function* () {
      const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "e7b-restart-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const launches = yield* Queue.unbounded<LaunchInput>();
      const gate = yield* Deferred.make<void>();
      const makeLayer = () =>
        ScheduledTaskService.layer.pipe(
          Layer.provideMerge(ScheduledTaskState.layer),
          Layer.provide(
            Layer.mergeAll(
              NodePlatformCrypto.layer,
              Layer.mock(E2eDeviceStore.E2eDeviceStore)({
                requireState: Effect.succeed("on"),
              }),
              Layer.mock(Scheduler.Scheduler)({
                register: (_name, work) => work.pipe(Effect.forkScoped, Effect.asVoid),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Queue.offer(launches, input).pipe(
                    Effect.andThen(Deferred.await(gate)),
                    Effect.as({
                      threadId: ThreadId.make("thread-restart"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        let savedRequest!: ScheduledTaskService.WebhookTriggerRequest;
        // Boot 1: accept delivery, wait until it enters launch, then shut down before completion.
        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({ schedule: signedSchedule() }),
          );
          savedRequest = requestFor(task);
          const first = yield* service.triggerWebhook(savedRequest);
          assert.equal(first._tag, "accepted");
          assert.equal(first._tag === "accepted" ? first.outcome : "", "accepted");
          yield* Queue.take(launches);
        }).pipe(Effect.provide(makeLayer()));

        // Boot 2: recovery picks up the pending delivery (still blocked on gate); replay must be duplicate.
        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* Queue.take(launches); // recovered pending delivery in flight
          const replay = yield* service.triggerWebhook(savedRequest);
          assert.equal(replay._tag, "accepted");
          assert.equal(replay._tag === "accepted" ? replay.outcome : "", "duplicate");
          yield* Deferred.succeed(gate, undefined);
          yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) => tasks[0]?.runCount === 1),
            Stream.runHead,
          );
          assert.equal(yield* Queue.size(launches), 0);
        }).pipe(Effect.provide(makeLayer()));
      }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, layerFiles)));
    }),
  );

  // Attack: attacker with hook URL floods bad signatures to pollute 30-day claim storage.
  it.effect("writes no claim row on bad signature, even with a relayDeliveryId", () =>
    withE7bService(({ service, launches, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({ schedule: signedSchedule() }),
        );
        const bad = yield* service.triggerWebhook(
          requestFor(task, {
            relayDeliveryId: "relay-bad-sig",
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": `sha256=${hmacHex(BODY_BYTES, "wrong-secret")}`,
            },
          }),
        );
        assert.equal(bad._tag, "rejected_signature");
        const claims = yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
        assert.equal(claims.length, 0);
        const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0]?.outcome, "rejected_signature");

        // Subsequent valid signature still runs.
        const good = yield* service.triggerWebhook(
          requestFor(task, { relayDeliveryId: "relay-bad-sig" }),
        );
        assert.equal(good._tag, "accepted");
        assert.equal(good._tag === "accepted" ? good.outcome : "", "accepted");
        yield* Queue.take(launches);
      }),
    ),
  );

  // Bug/attack: a disabled hook must not burn a valid delivery's 30-day claim.
  it.effect("writes no claim row when hook is disabled and runs the retry after re-enabling", () =>
    withE7bService(({ service, launches, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({ enabled: false, schedule: signedSchedule() }),
        );
        const req = requestFor(task, { relayDeliveryId: "relay-disabled" });
        const refused = yield* service.triggerWebhook(req);
        assert.equal(refused._tag, "disabled");
        const claims = yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
        assert.equal(claims.length, 0);

        yield* service.setEnabled({ id: task.id, enabled: true });
        const retried = yield* service.triggerWebhook(req);
        assert.equal(retried._tag, "accepted");
        assert.equal(retried._tag === "accepted" ? retried.outcome : "", "accepted");
        yield* Queue.take(launches);
      }),
    ),
  );

  // Bug: Mac-side failure before the agent turn starts must release the sig: claim so the sender's retry runs.
  it.effect(
    "releases the sig: claim on Mac-side dispatch failure before turn starts, and keeps it once started",
    () =>
      Effect.gen(function* () {
        let attempt = 0;
        const launches = yield* Queue.unbounded<LaunchInput>();
        yield* withE7bService(
          ({ service, sql }) =>
            Effect.gen(function* () {
              const { task } = yield* service.upsert(
                yield* webhookTaskInput({ schedule: signedSchedule() }),
              );
              const first = yield* service.triggerWebhook(requestFor(task));
              assert.equal(first._tag, "accepted");
              // Wait for the failed dispatch to complete and release its claim.
              yield* service.subscribeList().pipe(
                Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "failed"),
                Stream.runHead,
              );
              // Wait for dispatch fiber cleanup (pending entry removed).
              let remainingClaims =
                yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
              for (let i = 0; i < 200 && remainingClaims.length > 0; i++) {
                yield* Effect.yieldNow;
                remainingClaims = yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
              }
              assert.equal(remainingClaims.length, 0);

              // Sender retries the exact same signed request -> must run and succeed now.
              const retry = yield* service.triggerWebhook(requestFor(task));
              assert.equal(retry._tag, "accepted");
              assert.equal(retry._tag === "accepted" ? retry.outcome : "", "accepted");
              yield* Queue.take(launches);
              yield* service.subscribeList().pipe(
                Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "succeeded"),
                Stream.runHead,
              );

              // Once a turn has started, the claim stays and a replay is refused as duplicate.
              const replay = yield* service.triggerWebhook(requestFor(task));
              assert.equal(replay._tag, "accepted");
              assert.equal(replay._tag === "accepted" ? replay.outcome : "", "duplicate");
              const finalClaims = yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`;
              assert.equal(finalClaims.length, 1);
            }),
          {
            launch: (input) =>
              Effect.gen(function* () {
                attempt += 1;
                if (attempt === 1) {
                  return yield* Effect.fail(new Error("Mac-side launch failure") as never);
                }
                yield* Queue.offer(launches, input);
                return { threadId: ThreadId.make("thread-ok"), resumed: false } as never;
              }),
          },
        );
      }),
  );

  it.effect.each(["before", "after"] as const)(
    "a kill %s a signed delivery is saved loses it as little as it runs it twice",
    (at) =>
      Effect.gen(function* () {
        const there = yield* Deferred.make<void>();
        yield* withE7bService(
          ({ service, launches, restart }) =>
            Effect.gen(function* () {
              const { task } = yield* service.upsert(
                yield* webhookTaskInput({ schedule: signedSchedule() }),
              );
              yield* service.triggerWebhook(requestFor(task)).pipe(Effect.forkDetach);
              yield* Deferred.await(there);
              const next = yield* restart;
              // The sender never got an answer, so it sends the request again.
              const retry = yield* next.triggerWebhook(requestFor(task));
              assert.equal(retry._tag, "accepted");
              yield* Queue.take(launches).pipe(Effect.timeout("1 second"), TestClock.withLive);
              yield* next.triggerWebhook(requestFor(task));
              for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
              assert.equal(yield* Queue.size(launches), 0);
            }).pipe(Effect.orDie),
          { killed: { at, there } },
        );
      }),
  );

  it.effect(
    "recovery poll during a failing sig claim never runs a signed delivery that is rolled back",
    () =>
      Effect.gen(function* () {
        let triggerPoll: Effect.Effect<void> = Effect.void;
        let fired = false;
        yield* withE7bService(
          ({ service, launches, sql, poll }) =>
            Effect.gen(function* () {
              const { task } = yield* service.upsert(
                yield* webhookTaskInput({ schedule: signedSchedule() }),
              );
              triggerPoll = Effect.suspend(() => {
                if (fired) return Effect.void;
                fired = true;
                return Effect.forkDetach(poll).pipe(
                  Effect.andThen(Effect.yieldNow),
                  Effect.andThen(Effect.yieldNow),
                );
              });
              // Force the sig claim insert to fail once after durableState.update succeeds.
              yield* sql`
                CREATE TRIGGER fail_sig_claim
                BEFORE INSERT ON scheduled_task_webhook_relay_deliveries
                BEGIN
                  SELECT RAISE(ABORT, 'simulated claim write failure');
                END
              `;
              const failed = yield* service.triggerWebhook(requestFor(task)).pipe(Effect.result);
              assert.equal(failed._tag, "Failure");
              yield* sql`DROP TRIGGER fail_sig_claim`;
              // The rolled-back delivery must NOT have been launched by the concurrent poll.
              for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
              assert.equal(yield* Queue.size(launches), 0);
              // Sender retries once the claim store recovers: it runs exactly once.
              const retry = yield* service.triggerWebhook(requestFor(task));
              assert.equal(retry._tag, "accepted");
              yield* Queue.take(launches).pipe(Effect.timeout("1 second"), TestClock.withLive);
              for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
              assert.equal(yield* Queue.size(launches), 0);
            }).pipe(Effect.orDie),
          { onDeliveryAppended: Effect.suspend(() => triggerPoll) },
        );
      }),
  );

  // Bug: task disabled while a signed delivery is queued behind an earlier run must release its claim.
  it.effect("releases the sig: claim when a task is disabled while queued", () =>
    Effect.gen(function* () {
      const drained = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      yield* withE7bService(
        ({ service, launches, sql }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({ schedule: signedSchedule() }),
            );
            const body1 = new TextEncoder().encode('{"pull_request":{"url":"https://ex/1"}}');
            const body2 = new TextEncoder().encode('{"pull_request":{"url":"https://ex/2"}}');
            const req1 = requestFor(task, {
              body: body1,
              bodyText: new TextDecoder().decode(body1),
            });
            const req2 = requestFor(task, {
              body: body2,
              bodyText: new TextDecoder().decode(body2),
            });
            assert.equal((yield* service.triggerWebhook(req1))._tag, "accepted");
            yield* Queue.take(launches);
            const queued = yield* service.triggerWebhook(req2);
            assert.equal(queued._tag, "accepted");
            const key2 = expectedSigKey(task.id, body2);
            const rowsBeforeDisable = yield* sql`
              SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
              WHERE relay_delivery_id = ${key2}
            `;
            assert.equal(rowsBeforeDisable.length, 1);
            // Disable the task while req2 is waiting behind req1.
            yield* service.setEnabled({ id: task.id, enabled: false });
            yield* Deferred.succeed(gate, undefined);

            yield* Deferred.await(drained);
            const rows = yield* sql`
              SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
              WHERE relay_delivery_id = ${key2}
            `;
            assert.equal(rows.length, 0);

            // Re-enable and retry req2: it must run!
            yield* service.setEnabled({ id: task.id, enabled: true });
            const retry2 = yield* service.triggerWebhook(req2);
            assert.equal(retry2._tag, "accepted");
            assert.equal(retry2._tag === "accepted" ? retry2.outcome : "", "accepted");
            yield* Queue.take(launches);
          }),
        { gate, onDeliveriesDrained: drained },
      );
    }),
  );

  // Storage bound: 50,001st sig: claim row for a task evicts that task's oldest row, leaving 50,000.
  it.effect("evicts the oldest sig: claim row on the 50,001st verified delivery for a task", () =>
    withE7bService(({ service, launches, sql }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00.000Z"));
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({ schedule: signedSchedule() }),
        );
        const oldestBody = new TextEncoder().encode('{"pull_request":{"url":"https://ex/oldest"}}');
        const secondBody = new TextEncoder().encode('{"pull_request":{"url":"https://ex/second"}}');
        const oldestKey = expectedSigKey(task.id, oldestBody);
        const secondKey = expectedSigKey(task.id, secondBody);

        // Bulk-seed 50,000 sig: rows for this task plus 1 for another task in one transaction.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
              VALUES (${oldestKey}, ${task.id}, '2026-11-20T00:00:00.000Z'),
                     (${secondKey}, ${task.id}, '2026-11-20T00:00:01.000Z'),
                     ('sig:other-task-row', 'scheduled-task:other', '2026-11-19T00:00:00.000Z')
            `;
            yield* sql`
              WITH RECURSIVE seq(n) AS (
                SELECT 1
                UNION ALL
                SELECT n + 1 FROM seq WHERE n < 49998
              )
              INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
              SELECT 'sig:seed-' || n, ${task.id}, '2026-11-21T00:00:00.000Z' FROM seq
            `;
          }),
        );

        // 50,001st verified delivery.
        const fresh = yield* service.triggerWebhook(requestFor(task));
        assert.equal(fresh._tag, "accepted");
        assert.equal(fresh._tag === "accepted" ? fresh.outcome : "", "accepted");
        yield* Queue.take(launches);

        const [countRow] = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM scheduled_task_webhook_relay_deliveries
          WHERE task_id = ${task.id} AND relay_delivery_id LIKE 'sig:%'
        `;
        assert.equal(countRow?.count, 50_000);

        // Oldest evicted, second kept, other task untouched.
        const oldestCheck = yield* sql`
          SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
          WHERE relay_delivery_id = ${oldestKey}
        `;
        assert.equal(oldestCheck.length, 0);
        const secondCheck = yield* sql`
          SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
          WHERE relay_delivery_id = ${secondKey}
        `;
        assert.equal(secondCheck.length, 1);
        const otherCheck = yield* sql`
          SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
          WHERE relay_delivery_id = 'sig:other-task-row'
        `;
        assert.equal(otherCheck.length, 1);
      }),
    ),
  );

  // Retention: cleanup runs without a relayDeliveryId, keeping sig: rows 30 days and others 48 hours.
  it.effect(
    "prunes non-sig claims after 48h and sig: claims after 30d on direct webhook calls without relayDeliveryId",
    () =>
      withE7bService(({ service, launches, sql }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-29T12:00:00.000Z"));
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({ schedule: signedSchedule() }),
          );
          const now = yield* DateTime.now;
          const iso = (d: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(d));
          yield* sql`
            INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
            VALUES ('relay-old-49h', ${task.id}, ${iso(DateTime.subtract(now, { hours: 49 }))}),
                   ('relay-fresh-47h', ${task.id}, ${iso(DateTime.subtract(now, { hours: 47 }))}),
                   ('sig:old-31d', ${task.id}, ${iso(DateTime.subtract(now, { days: 31 }))}),
                   ('sig:kept-29d', ${task.id}, ${iso(DateTime.subtract(now, { days: 29 }))})
          `;

          // Advance past the 1-minute prune throttle after service startup.
          yield* TestClock.adjust("61 seconds");

          // Direct call with NO relayDeliveryId.
          const res = yield* service.triggerWebhook(requestFor(task));
          assert.equal(res._tag, "accepted");
          yield* Queue.take(launches);

          const remaining = (yield* sql<{ relay_delivery_id: string }>`
              SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
              ORDER BY relay_delivery_id ASC
            `).map((r) => r.relay_delivery_id);

          assert.notInclude(remaining, "relay-old-49h");
          assert.notInclude(remaining, "sig:old-31d");
          assert.include(remaining, "relay-fresh-47h");
          assert.include(remaining, "sig:kept-29d");
        }),
      ),
  );

  // Attack: relay modifies unsigned query/headers/method/path/content-type on a signed hook.
  it.effect(
    "strips unsigned request parts from prompt when toggle is off and marks them when toggle is on",
    () =>
      withE7bService(({ service, launches }) =>
        Effect.gen(function* () {
          const promptTemplate =
            "body={{body.action}} q={{query.x}} h={{headers.x-event}} H={{headers}} Q={{query}} R={{request}}";
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({
              prompt: promptTemplate,
              schedule: signedSchedule(),
            }),
          );

          // Toggle off: query, headers, method, path, and forged content-type must not affect prompt.
          const first = yield* service.triggerWebhook(
            requestFor(task, {
              query: "x=INJECTED_QUERY",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                "x-event": "INJECTED_HEADER",
                "x-hub-signature-256": `sha256=${hmacHex(BODY_BYTES)}`,
              },
            }),
          );
          assert.equal(first._tag, "accepted");
          const launchOff = yield* Queue.take(launches);
          const textOff = launchOff.initialMessage?.text ?? "";
          assert.include(textOff, "body=opened");
          assert.notInclude(textOff, "INJECTED_QUERY");
          assert.notInclude(textOff, "INJECTED_HEADER");
          assert.notInclude(textOff, "POST /api/hooks/");
          assert.include(textOff, `R=${BODY_JSON}`);

          // Turn on showUnsignedRequestParts with OwnerSession.
          const { task: taskOn } = yield* service
            .upsert(
              yield* webhookTaskInput({
                prompt: promptTemplate,
                schedule: signedSchedule({ showUnsignedRequestParts: true }),
              }),
            )
            .pipe(
              Effect.provideService(OwnerSession.OwnerSession, { source: "desktop-bootstrap" }),
            );

          const body2 = new TextEncoder().encode(JSON.stringify({ action: "closed" }));
          const second = yield* service.triggerWebhook(
            requestFor(taskOn, {
              body: body2,
              bodyText: new TextDecoder().decode(body2),
              query: "x=FROM_RELAY",
              headers: {
                "content-type": "application/json",
                "x-event": "push",
                "x-hub-signature-256": `sha256=${hmacHex(body2)}`,
              },
            }),
          );
          assert.equal(second._tag, "accepted");
          const launchOn = yield* Queue.take(launches);
          const textOn = launchOn.initialMessage?.text ?? "";
          assert.include(textOn, "body=closed");
          assert.include(textOn, "q=[unsigned, may have been changed in transit] FROM_RELAY");
          assert.include(textOn, "h=[unsigned, may have been changed in transit] push");
          assert.include(textOn, "H=Not signed; may have been changed in transit:\n");
          assert.include(textOn, "Q=Not signed; may have been changed in transit:\n");
          assert.include(
            textOn,
            "R=Not signed; may have been changed in transit:\nPOST /api/hooks/",
          );
        }),
      ),
  );

  // Attack: non-OwnerSession (remote client, E2E session, MCP agent) tries to toggle showUnsignedRequestParts under require.
  it.effect("refuses setting showUnsignedRequestParts without OwnerSession under require", () =>
    withE7bService(({ service }) =>
      Effect.gen(function* () {
        // 1. Creating with showUnsignedRequestParts: true without OwnerSession fails.
        const createErr = yield* service
          .upsert(
            yield* webhookTaskInput({
              schedule: signedSchedule({ showUnsignedRequestParts: true }),
            }),
          )
          .pipe(Effect.flip);
        assert.include(createErr.message.toLowerCase(), "desktop");

        // 2. Even an E2E session wrapping desktopBootstrap does NOT have OwnerSession.
        const e2eErr = yield* service
          .upsert(
            yield* webhookTaskInput({
              schedule: signedSchedule({ showUnsignedRequestParts: true }),
            }),
          )
          .pipe(
            OwnerSession.withAuthenticatedSession({ desktopBootstrap: true }, "e2e"),
            Effect.flip,
          );
        assert.include(e2eErr.message.toLowerCase(), "desktop");

        // 3. Creating with OwnerSession succeeds.
        const { task } = yield* service
          .upsert(
            yield* webhookTaskInput({
              schedule: signedSchedule({ showUnsignedRequestParts: true }),
            }),
          )
          .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "desktop-bootstrap" }));
        assert.equal(
          task.schedule.type === "webhook" ? task.schedule.showUnsignedRequestParts : undefined,
          true,
        );

        // 4. Toggling it off without OwnerSession is also refused.
        const toggleOffErr = yield* service
          .upsert(
            yield* webhookTaskInput({
              schedule: signedSchedule({ showUnsignedRequestParts: false }),
            }),
          )
          .pipe(Effect.flip);
        assert.include(toggleOffErr.message.toLowerCase(), "desktop");

        // 5. Editing title without OwnerSession while leaving showUnsignedRequestParts untouched succeeds and preserves true.
        const edited = yield* service.upsert(
          yield* webhookTaskInput({
            title: "Renamed Hook",
            schedule: signedSchedule(),
          }),
        );
        assert.equal(edited.task.title, "Renamed Hook");
        assert.equal(
          edited.task.schedule.type === "webhook"
            ? edited.task.schedule.showUnsignedRequestParts
            : undefined,
          true,
        );
      }),
    ),
  );

  // Base64 signature whitespace variant also deduplicates cleanly.
  it.effect("deduplicates base64 signature with trailing whitespace", () =>
    withE7bService(({ service, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              signature: { header: "x-sig", encoding: "base64", prefix: "", secret: SECRET },
            },
          }),
        );
        const b64 = hmacBase64(BODY_BYTES);
        const first = yield* service.triggerWebhook(
          requestFor(task, { headers: { "content-type": "application/json", "x-sig": b64 } }),
        );
        assert.equal(first._tag === "accepted" ? first.outcome : "", "accepted");
        const replay = yield* service.triggerWebhook(
          requestFor(task, {
            headers: { "content-type": "application/json", "x-sig": `  ${b64}  ` },
          }),
        );
        assert.equal(replay._tag === "accepted" ? replay.outcome : "", "duplicate");
        yield* Queue.take(launches);
        assert.equal(yield* Queue.size(launches), 0);
      }),
    ),
  );

  // Preview parity & dark-mode check: previewWebhook mirrors triggerWebhook strip/mark rules under require,
  // and everything stays dark (existing behavior preserved) while require is off.
  it.effect(
    "applies strip/mark rules to previewWebhook under require and stays dark while require is off",
    () =>
      withE7bService(
        ({ service, launches, setRequire }) =>
          Effect.gen(function* () {
            // While require is off: unsigned hook works, query/headers render unprefixed.
            const { task: unsigned } = yield* service.upsert(
              yield* webhookTaskInput({
                id: "scheduled-task:dark-unsigned",
                prompt: "q={{query.x}} b={{body.action}}",
                schedule: { type: "webhook" },
              }),
            );
            const offRes = yield* service.triggerWebhook(
              requestFor(unsigned, {
                query: "x=hello",
                headers: { "content-type": "application/json" },
              }),
            );
            assert.equal(offRes._tag, "accepted");
            const offLaunch = yield* Queue.take(launches);
            assert.equal(offLaunch.initialMessage?.text, "q=hello b=opened");

            // Under require: previewWebhook strips when toggle is off, marks when toggle is on.
            yield* setRequire("on");
            const { task: signed } = yield* service.upsert(
              yield* webhookTaskInput({
                id: "scheduled-task:preview-signed",
                prompt: "q={{query.x}} b={{body.action}}",
                schedule: signedSchedule(),
              }),
            );
            const previewStrip = yield* service.previewWebhook({
              id: signed.id,
              method: "POST",
              path: "/sample",
              query: "x=injected",
              headers: { "content-type": "application/json" },
              bodyText: BODY_JSON,
            });
            assert.equal(previewStrip.prompt, "q= b=opened");

            yield* service
              .upsert(
                yield* webhookTaskInput({
                  id: signed.id,
                  prompt: "q={{query.x}} b={{body.action}}",
                  schedule: signedSchedule({ showUnsignedRequestParts: true }),
                }),
              )
              .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
            const previewMark = yield* service.previewWebhook({
              id: signed.id,
              method: "POST",
              path: "/sample",
              query: "x=visible",
              headers: { "content-type": "application/json" },
              bodyText: BODY_JSON,
            });
            assert.equal(
              previewMark.prompt,
              "q=[unsigned, may have been changed in transit] visible b=opened",
            );
          }),
        { require: "off" },
      ),
  );
});
