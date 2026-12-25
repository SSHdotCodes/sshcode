import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { readMistralUsageLimits } from "./mistralUsageLimits.ts";

const read = (budget: unknown, subscription: unknown = { vibe_payg_enabled: false }) =>
  readMistralUsageLimits(Effect.succeed(Redacted.make("fake-key"))).pipe(
    Effect.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layer)),
    Effect.provideService(FetchHttpClient.Fetch, async (input) =>
      Response.json(String(input).endsWith("/budget") ? budget : subscription),
    ),
  );

it.effect("shows the week beside the month, without the amounts Mistral stops sending", () =>
  Effect.gen(function* () {
    const limits = yield* read({
      vibe_budget: {
        included: true,
        usage_percentage: 41.5,
        reset_at: "2027-02-01T00:00:00Z",
        payg_enabled: false,
        windows: [
          { name: "month", usage_percentage: 41.5, resets_at: "2027-02-01T00:00:00Z" },
          { name: "week", usage_percentage: 100, resets_at: "2027-01-18T09:00:00Z" },
          { name: "week" },
        ],
      },
      api_budget: { included: false, usage_percentage: 0, reset_at: null },
    });
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toEqual([
      {
        id: "vibe_week",
        kind: "weekly",
        label: "Vibe & Studio · Weekly",
        windowDurationMins: 10_080,
        usedPercent: 100,
        limited: true,
        resetsAt: "2027-01-18T09:00:00.000Z",
      },
      {
        id: "vibe",
        kind: "monthly",
        label: "Vibe & Studio",
        usedPercent: 41.5,
        limited: false,
        resetsAt: "2027-02-01T00:00:00.000Z",
        payAsYouGo: false,
      },
    ]);
  }),
);

it.effect(
  "a week that starts with the next request has no reset yet, and pay-as-you-go no end",
  () =>
    Effect.gen(function* () {
      const limits = yield* read(
        {
          vibe_budget: {
            usage_percentage: 0,
            reset_at: "2027-02-01T00:00:00Z",
            payg_enabled: true,
            windows: [{ name: "week", usage_percentage: 0, resets_at: null }],
          },
        },
        { vibe_payg_enabled: null },
      );
      expect(
        limits.windows.map(({ id, resetsAt, informational }) => [id, resetsAt, informational]),
      ).toEqual([
        ["vibe_week", undefined, true],
        ["vibe", "2027-02-01T00:00:00.000Z", true],
      ]);
    }),
);

it.effect("an account whose plan includes nothing says so instead of a failed reading", () =>
  Effect.gen(function* () {
    const limits = yield* read({
      vibe_budget: null,
      api_budget: { included: false, usage_percentage: 0 },
    });
    expect(limits.unavailable).toEqual({
      reason: "unsupported",
      message: "This Mistral account has no included usage.",
    });
  }),
);
