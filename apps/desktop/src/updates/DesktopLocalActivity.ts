import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopControl from "../backend/DesktopControl.ts";

const LocalActivity = Schema.Struct({ working: Schema.Number });
const REQUEST_TIMEOUT = Duration.seconds(5);

/**
 * How many chats have an agent working on this app's backends. The primary
 * backend answers over its local control channel (`/local/activity`); other
 * backends, and a primary whose control listener is unavailable, answer on
 * the direct-local `/api/local/activity` (404 there while end-to-end require
 * is on). An update install waits for it to reach zero when the user picks
 * "when idle".
 */
export class DesktopLocalActivity extends Context.Service<
  DesktopLocalActivity,
  {
    /**
     * The sum over running backends; 0 when none runs. None (unknown) when any
     * running backend could not say: unknown is never idle.
     */
    readonly workingChats: Effect.Effect<Option.Option<number>>;
  }
>()("@t3tools/desktop/updates/DesktopLocalActivity") {}

export const layer = Layer.effect(
  DesktopLocalActivity,
  Effect.gen(function* () {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const client = yield* HttpClient.HttpClient;
    const control = yield* DesktopControl.DesktopControl;

    const ask = (httpBaseUrl: URL) =>
      client.get(new URL("/api/local/activity", httpBaseUrl)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(LocalActivity)),
        Effect.map((body) => Option.some(body.working)),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => Option.none<number>()),
      );

    return DesktopLocalActivity.of({
      workingChats: Effect.gen(function* () {
        const instances = yield* pool.list;
        const counts = yield* Effect.forEach(
          instances,
          (instance) =>
            Effect.all([instance.snapshot, instance.currentConfig]).pipe(
              Effect.flatMap(([{ desiredRunning }, config]) =>
                // A backend that was never started or was stopped has nothing to cut.
                (desiredRunning ? config : Option.none()).pipe(
                  Option.match({
                    onNone: () => Effect.succeed(Option.some(0)),
                    onSome: (config) =>
                      instance.id === DesktopBackendPool.PRIMARY_INSTANCE_ID
                        ? control.localActivity.pipe(
                            // Once more on a failed request: a challenge can expire or be evicted.
                            Effect.retry({
                              times: 1,
                              while: (error) => error.stage !== "discovery",
                            }),
                            Effect.map(Option.some),
                            Effect.catch(() => ask(config.httpBaseUrl)),
                          )
                        : ask(config.httpBaseUrl),
                  }),
                ),
              ),
            ),
          { concurrency: "unbounded" },
        );
        return Option.all(counts).pipe(
          Option.map((answered) => answered.reduce((sum, count) => sum + count, 0)),
        );
      }),
    });
  }),
);
