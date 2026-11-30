import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopControl from "../backend/DesktopControl.ts";
import * as DesktopLocalActivity from "./DesktopLocalActivity.ts";

const instance = (
  id: DesktopBackendManager.BackendInstanceId,
  port: number,
): DesktopBackendPool.DesktopBackendInstance => ({
  id,
  label: Effect.succeed(String(id)),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeed(
    Option.some({
      httpBaseUrl: new URL(`http://127.0.0.1:${port}`),
    } as DesktopBackendManager.DesktopBackendStartConfig),
  ),
  snapshot: Effect.succeed({
    activePid: Option.some(1),
    desiredRunning: true,
    ready: true,
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
});

/** Sums the backends' answers; records every main-listener URL it was asked. */
const workingChats = (input: {
  readonly instances: ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>;
  readonly control: Effect.Effect<number, ControlClient.ControlClientError>;
  readonly http: Readonly<Record<string, number>>;
}) =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        asked.push(request.url);
        const working = input.http[new URL(request.url).port];
        return HttpClientResponse.fromWeb(
          request,
          working === undefined ? new Response(null, { status: 404 }) : Response.json({ working }),
        );
      }),
    );
    const result = yield* Effect.flatMap(
      DesktopLocalActivity.DesktopLocalActivity,
      (activity) => activity.workingChats,
    ).pipe(
      Effect.provide(
        DesktopLocalActivity.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(DesktopBackendPool.DesktopBackendPool)({
                list: Effect.succeed(input.instances),
              }),
              Layer.mock(DesktopControl.DesktopControl)({ localActivity: input.control }),
              Layer.succeed(HttpClient.HttpClient, client),
            ),
          ),
        ),
      ),
    );
    return { result, asked };
  });

const PRIMARY = DesktopBackendPool.PRIMARY_INSTANCE_ID;
const OTHER = DesktopBackendManager.BackendInstanceId("wsl");

// §9.2 row 2: the primary backend's count comes over the control channel, so it keeps
// working when the main-listener route answers 404 under require.
it.effect("reads the primary backend over the control channel", () =>
  Effect.gen(function* () {
    const { result, asked } = yield* workingChats({
      instances: [instance(PRIMARY, 3773)],
      control: Effect.succeed(3),
      http: {},
    });
    expect(result).toEqual(Option.some(3));
    expect(asked).toEqual([]);
  }),
);

// A primary whose control listener did not start (or runs on Windows) still answers on its port;
// other backends have no control channel reachable from here.
it.effect("falls back to the main listener and asks other backends there", () =>
  Effect.gen(function* () {
    const { result, asked } = yield* workingChats({
      instances: [instance(PRIMARY, 3773), instance(OTHER, 3774)],
      control: Effect.fail(new ControlClient.ControlClientError({ stage: "discovery" })),
      http: { "3773": 2, "3774": 1 },
    });
    expect(result).toEqual(Option.some(3));
    expect(asked.toSorted()).toEqual([
      "http://127.0.0.1:3773/api/local/activity",
      "http://127.0.0.1:3774/api/local/activity",
    ]);
  }),
);

it.effect("reports none when no backend can say", () =>
  Effect.gen(function* () {
    const { result } = yield* workingChats({
      instances: [instance(PRIMARY, 3773)],
      control: Effect.fail(new ControlClient.ControlClientError({ stage: "request", status: 501 })),
      http: {},
    });
    expect(result).toEqual(Option.none());
  }),
);

// Review: under require the primary backend's main-listener route answers 404. If its control
// call fails transiently while a secondary backend (WSL) reports 0, summing only the backends
// that answered returns Some(0) and tells DesktopUpdates to install immediately, cutting primary chats.
it.effect(
  "does not report zero working chats when the primary backend fails to answer under require",
  () =>
    Effect.gen(function* () {
      const { result } = yield* workingChats({
        instances: [instance(PRIMARY, 3773), instance(OTHER, 3774)],
        control: Effect.fail(
          new ControlClient.ControlClientError({ stage: "request", status: 500 }),
        ),
        http: { "3774": 0 },
      });
      expect(result).toEqual(Option.none());
    }),
);

// Ruling 2: one failed control request (an expired or evicted challenge) is asked once more
// before the main-listener fallback, which answers 404 under require.
it.effect("asks the control channel once more after a failed request", () =>
  Effect.gen(function* () {
    let calls = 0;
    const { result, asked } = yield* workingChats({
      instances: [instance(PRIMARY, 3773)],
      control: Effect.suspend(() =>
        ++calls === 1
          ? Effect.fail(new ControlClient.ControlClientError({ stage: "request", status: 401 }))
          : Effect.succeed(2),
      ),
      http: {},
    });
    expect(result).toEqual(Option.some(2));
    expect(calls).toBe(2);
    expect(asked).toEqual([]);
  }),
);

it.effect("counts a stopped backend as zero, not unknown", () =>
  Effect.gen(function* () {
    const stopped = {
      ...instance(OTHER, 3774),
      snapshot: Effect.succeed({
        activePid: Option.none(),
        desiredRunning: false,
        ready: false,
        restartAttempt: 0,
        restartScheduled: false,
      }),
    };
    const { result, asked } = yield* workingChats({
      instances: [instance(PRIMARY, 3773), stopped],
      control: Effect.succeed(1),
      http: {},
    });
    expect(result).toEqual(Option.some(1));
    expect(asked).toEqual([]);
  }),
);
