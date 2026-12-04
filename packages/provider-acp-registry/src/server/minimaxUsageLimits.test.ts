import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  MINIMAX_USAGE_URL,
  miniMaxUsageWindows,
  readMiniMaxUsageLimits,
} from "./minimaxUsageLimits.ts";

// What the endpoint answered for an unused Explore plan on 2026-12-03.
const general = {
  start_time: 1796332946029,
  end_time: 1796350946029,
  remains_time: 17999991,
  current_interval_total_count: 0,
  current_interval_usage_count: 0,
  model_name: "general",
  current_weekly_total_count: 0,
  current_weekly_usage_count: 0,
  weekly_start_time: 1796332946029,
  weekly_end_time: 1796937746029,
  weekly_remains_time: 604799991,
  current_interval_status: 1,
  current_interval_remaining_percent: 100,
  current_weekly_status: 1,
  current_weekly_remaining_percent: 100,
};
const body = (modelRemains: ReadonlyArray<unknown>, status = 0) => ({
  model_remains: modelRemains,
  base_resp: { status_code: status, status_msg: status === 0 ? "success" : "failed" },
});

const read = (answer: unknown, status = 200) => {
  const requests: Array<{
    url: string;
    authorization: string | undefined;
    agent: string | undefined;
  }> = [];
  return readMiniMaxUsageLimits(Effect.succeed(Redacted.make("sk-cp-fixture"))).pipe(
    Effect.map((limits) => ({ limits, requests })),
    Effect.provide(
      Layer.merge(
        NodeServices.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              requests.push({
                url: request.url,
                authorization: request.headers.authorization,
                agent: request.headers["user-agent"],
              });
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(answer), { status }),
              );
            }),
          ),
        ),
      ),
    ),
  );
};

describe("miniMaxUsageWindows", () => {
  it("reads the 5-hour and weekly windows of an unused plan", () => {
    assert.deepEqual(miniMaxUsageWindows([general]), [
      {
        id: "general:session",
        kind: "session",
        label: "5-hour",
        usedPercent: 0,
        limited: false,
        resetsAt: "2026-12-04T02:22:26.029Z",
        windowDurationMins: 300,
      },
      {
        id: "general:weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 0,
        limited: false,
        resetsAt: "2026-12-10T21:22:26.029Z",
        windowDurationMins: 10_080,
      },
    ]);
  });

  it("names other model groups and keeps only the windows they count", () => {
    const windows = miniMaxUsageWindows([
      { ...general, current_interval_remaining_percent: 37.5, current_weekly_remaining_percent: 0 },
      {
        model_name: "MiniMax-M4",
        weekly_start_time: 1796332946029,
        weekly_end_time: 1796937746029,
        current_weekly_total_count: 200,
        current_weekly_usage_count: 50,
      },
      "not an entry",
      { model_name: "video" },
    ]);
    assert.deepEqual(
      windows.map(({ id, label, usedPercent, limited }) => ({ id, label, usedPercent, limited })),
      [
        { id: "general:session", label: "5-hour", usedPercent: 62.5, limited: false },
        { id: "general:weekly", label: "Weekly", usedPercent: 100, limited: true },
        { id: "MiniMax-M4:weekly", label: "MiniMax-M4 · Weekly", usedPercent: 25, limited: false },
      ],
    );
  });
});

describe("readMiniMaxUsageLimits", () => {
  it.effect("asks MiniMax with the plan key and reports its windows", () =>
    Effect.gen(function* () {
      const { limits, requests } = yield* read(body([general]));
      assert.deepEqual(requests, [
        { url: MINIMAX_USAGE_URL, authorization: "Bearer sk-cp-fixture", agent: "http-client/1.0" },
      ]);
      assert.deepEqual(
        limits.windows.map((window) => window.id),
        ["general:session", "general:weekly"],
      );
      assert.isUndefined(limits.unavailable);
      assert.match(limits.credentialFingerprint ?? "", /^[0-9a-f]{64}$/u);
      assert.notInclude(JSON.stringify(limits), "sk-cp-fixture");
    }),
  );

  it.effect("reports a failed probe for a refused key, an error body or no windows", () =>
    Effect.gen(function* () {
      for (const [answer, status] of [
        [{ error: "unauthorized" }, 401],
        [body([], 1004), 200],
        [body([{ model_name: "video" }]), 200],
      ] as const) {
        const { limits } = yield* read(answer, status);
        assert.deepEqual(limits.windows, []);
        assert.equal(limits.unavailable?.reason, "probeFailed");
      }
    }),
  );

  it.effect("names the variable to set when the instance has no key", () =>
    Effect.gen(function* () {
      const limits = yield* readMiniMaxUsageLimits(Effect.succeed(undefined)).pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no request")),
            ),
          ),
        ),
      );
      assert.equal(limits.requiredApiKey, "MCODE_PROVIDER_API_KEY");
      assert.equal(limits.unavailable?.reason, "unsupported");
    }),
  );
});
