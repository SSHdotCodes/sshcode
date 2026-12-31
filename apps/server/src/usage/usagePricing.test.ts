import { describe, expect, it } from "@effect/vitest";

import { cursorRateModel } from "@t3tools/provider-cursor/server/accountUsage";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import {
  cacheSavingsUsd,
  createOverrideRateTable,
  lookupRate,
  parseRateTable,
  priceUsage,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
      });
    }
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(1.5);
  });

  it("prices Cursor cache savings at the base model rate", () => {
    const table = parseRateTable({
      "claude-fable-5-1": rate(10e-6, 1e-6),
      "xai/grok-4.7": rate(2e-6, 0.5e-6),
      "openrouter/x-ai/grok-4.7": rate(3e-6, 0.5e-6),
    });
    const cursorRecord = (model: string) => ({
      ...record(model, 0.25),
      rateModel: cursorRateModel(model),
    });

    expect(cacheSavingsUsd(table, cursorRecord("claude-fable-5-1-thinking-high"))).toBeCloseTo(9);
    expect(cacheSavingsUsd(table, cursorRecord("cursor-grok-4.7-high-fast"))).toBeCloseTo(1.5);
    expect(cacheSavingsUsd(table, cursorRecord("default"))).toBe(0);
    expect(priceUsage(table, cursorRecord("grok-4.7-xhigh-fast"))).toMatchObject({
      costUsd: 0.25,
      costSource: "providerReported",
    });
  });

  it("prices unknown models offline and uses input prices for omitted cache rates", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
    });

    expect(priceUsage(table, record("example-model"), overrides)).toMatchObject({
      costUsd: 14,
      costSource: "modelPriced",
    });
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(0);
  });

  it("preserves explicit zero rates and matches only the exact trimmed model ID", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      " vendor/example-model[1m] ": {
        inputCostPerMillionTokens: 0,
        outputCostPerMillionTokens: 0,
      },
    });
    expect(priceUsage(table, record(" vendor/example-model[1m] ", 99), overrides)).toMatchObject({
      costUsd: 0,
      costSource: "modelPriced",
    });
    for (const model of [
      "example-model[1m]",
      "vendor/example-model",
      "vendor/Example-model[1m]",
      "other/example-model[1m]",
    ]) {
      expect(priceUsage(table, record(model), overrides).costSource).toBe("unpriced");
      expect(priceUsage(table, record(model, 99), overrides)).toEqual({
        costUsd: 99,
        costSource: "providerReported",
        categoryCostUsd: null,
        speedPremiumUsd: 0,
      });
    }
  });

  it("prices fast-mode requests at the model's published fast multiple", () => {
    const table = parseRateTable({
      "claude-opus-5-5": { ...rate(4e-6, 2e-7), provider_specific_entry: { fast: 2, us: 1.1 } },
      "claude-fable-5-1": { ...rate(1e-5, 2.5e-7), provider_specific_entry: { us: 1.1 } },
    });
    const overrides = createOverrideRateTable({
      "claude-opus-5-5": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 20 },
    });
    const cost = (model: string, speed: UsageSpeed, custom?: typeof overrides) =>
      priceUsage(table, record(model, null, speed), custom).costUsd;

    expect(cost("claude-opus-5-5", "fast")).toBeCloseTo(2 * cost("claude-opus-5-5", "standard"));
    expect(cacheSavingsUsd(table, record("claude-opus-5-5", null, "fast"))).toBeCloseTo(
      2 * cacheSavingsUsd(table, record("claude-opus-5-5")),
    );
    // No published fast tier, and custom prices, both stay at the standard rate.
    expect(cost("claude-fable-5-1", "fast")).toBe(cost("claude-fable-5-1", "standard"));
    expect(cost("claude-opus-5-5", "fast", overrides)).toBe(
      cost("claude-opus-5-5", "standard", overrides),
    );
  });

  it("prices a Claude session the way Claude Code itself does, hour-long cache writes included", () => {
    // Tokens and total_cost_usd as Claude Code 2.1.358 reported them for one session.
    const table = parseRateTable({
      "claude-opus-5-5": {
        input_cost_per_token: 4e-6,
        output_cost_per_token: 2e-5,
        cache_read_input_token_cost: 2e-7,
        cache_creation_input_token_cost: 5e-6,
        cache_creation_input_token_cost_above_1hr: 8e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const session = {
      model: "claude-opus-5-5",
      totals: {
        uncachedInputTokens: 6,
        cachedInputTokens: 10_000,
        cacheCreationTokens: 3000,
        outputTokens: 2100,
        reasoningTokens: 0,
      },
      hourCacheCreationTokens: 3000,
      reportedCostUsd: null,
      speed: "standard",
    } as const;
    const priced = priceUsage(table, session);
    expect(priced.costUsd).toBeCloseTo(0.068024, 9);
    expect(priced.categoryCostUsd?.cacheWrite).toBeCloseTo(0.024, 9);
    expect(priceUsage(table, { ...session, speed: "fast" }).costUsd).toBeCloseTo(0.136048, 9);
    // A mix of lifetimes charges each part its own price.
    expect(
      priceUsage(table, { ...session, hourCacheCreationTokens: 1000 }).categoryCostUsd?.cacheWrite,
    ).toBeCloseTo(0.018, 9);
    // A custom price has one cache-write rate and applies to all of it.
    const custom = createOverrideRateTable({
      "claude-opus-5-5": {
        inputCostPerMillionTokens: 4,
        outputCostPerMillionTokens: 20,
        cacheWriteCostPerMillionTokens: 1,
      },
    });
    expect(priceUsage(table, session, custom).categoryCostUsd?.cacheWrite).toBeCloseTo(0.003, 9);
  });

  it("prices a long request the way Claude Code itself does", () => {
    // Two requests of about 120,000 tokens each: Claude Code 2.1.358 reported $0.020253.
    const table = parseRateTable({
      "claude-haiku-5-5": {
        input_cost_per_token: 1e-7,
        output_cost_per_token: 5e-7,
        cache_read_input_token_cost: 1e-8,
        cache_creation_input_token_cost: 1.25e-7,
        cache_creation_input_token_cost_above_1hr: 2e-7,
        input_cost_per_token_above_100k_tokens: 5e-7,
        output_cost_per_token_above_100k_tokens: 2.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 5e-8,
        cache_creation_input_token_cost_above_100k_tokens: 6.25e-7,
        cache_creation_input_token_cost_above_1hr_above_100k_tokens: 1e-6,
      },
    });
    const request = (read: number, write: number, output: number) => ({
      provider: "claude" as const,
      model: "claude-haiku-5-5",
      totals: {
        uncachedInputTokens: 3,
        cachedInputTokens: read,
        cacheCreationTokens: write,
        outputTokens: output,
        reasoningTokens: 0,
      },
      hourCacheCreationTokens: write,
      reportedCostUsd: null,
      speed: "standard" as const,
    });
    const session = (read: number) =>
      priceUsage(table, request(read, 1000, 700)).costUsd +
      priceUsage(table, request(read, 2000, 1400)).costUsd;
    expect(session(120_000)).toBeCloseTo(0.020253, 9);
    expect(session(5000)).toBeCloseTo(0.0017506, 9);
    expect(cacheSavingsUsd(table, request(120_000, 0, 0))).toBeCloseTo(120_000 * 4.5e-7, 9);
    // The step is above the length, not at it.
    expect(priceUsage(table, request(99_997, 0, 0)).costUsd).toBeCloseTo(0.00100027, 9);
    // A turn's sum does not tell how long its requests were.
    const { provider: _oneRequest, ...sum } = request(120_000, 1000, 700);
    expect(priceUsage(table, sum).costUsd).toBeLessThan(0.002);
  });

  it("prices a long request at its own fast and ultrafast rates", () => {
    const table = parseRateTable({
      "gpt-6.2-sol": {
        ...rate(2e-6),
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        input_cost_per_token_above_272k_tokens: 4e-6,
        output_cost_per_token_above_272k_tokens: 1.5e-5,
        input_cost_per_token_above_272k_tokens_priority: 8e-6,
        output_cost_per_token_above_272k_tokens_priority: 3e-5,
      },
    });
    const cost = (tokens: number, speed: UsageSpeed) =>
      priceUsage(table, {
        provider: "codex",
        model: "gpt-6.2-sol",
        totals: {
          ...totals,
          uncachedInputTokens: tokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
        },
        reportedCostUsd: null,
        speed,
      });
    expect(cost(272_000, "fast").costUsd).toBeCloseTo(1.088, 9);
    expect(cost(300_000, "standard").costUsd).toBeCloseTo(1.2, 9);
    expect(cost(300_000, "fast")).toMatchObject({ costUsd: 2.4, speedPremiumUsd: 1.2 });
    // No faster rate published for long requests: they bill at the long standard rate.
    expect(cost(300_000, "ultrafast").costUsd).toBeCloseTo(1.2, 9);
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      speedPremiumUsd: expect.closeTo(29.4),
    });
    // A reported cost keeps its total and splits in proportion to list rates.
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      speedPremiumUsd: expect.closeTo(14.7),
    });
    // Without rates there is nothing to split it by.
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
        // No ultrafast cache rate: keeps the standard 10:1 input-to-cache ratio.
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(cacheSavingsUsd(table, record("gpt-6-astra", null, "ultrafast"))).toBeCloseTo(
      6 * cacheSavingsUsd(table, record("gpt-6-astra")),
    );
    // A tier the model does not publish bills at the standard rate.
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("keeps the canonical Fable rate separate from DeepInfra in either order", () => {
    const canonical = ["claude-fable-5", rate(1e-5, 1e-6)] as const;
    const deepInfra = ["deepinfra/anthropic/claude-fable-5", rate(1e-5)] as const;

    for (const entries of [
      [canonical, deepInfra],
      [deepInfra, canonical],
    ]) {
      const table = parseRateTable(Object.fromEntries(entries));

      expect(lookupRate(table, "claude-fable-5")?.cacheReadCostPerToken).toBe(1e-6);
      expect(lookupRate(table, "deepinfra/anthropic/claude-fable-5")?.cacheReadCostPerToken).toBe(
        1e-5,
      );
      expect(lookupRate(table, "other/claude-fable-5")).toBeNull();
    }
  });

  it("prices a bracketed context-tier variant at the base model's rate", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("keeps a bare alias when a reseller entry omits the fast tier", () => {
    const table = parseRateTable({
      "provider-a/example-model": {
        ...rate(1),
        input_cost_per_token_priority: 2,
        output_cost_per_token_priority: 10,
      },
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("leaves an ambiguous bare name unpriced", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(3),
    });

    expect(lookupRate(table, "provider-a/example-model")?.inputCostPerToken).toBe(1);
    expect(lookupRate(table, "provider-b/example-model")?.inputCostPerToken).toBe(3);
    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("prices a bare name as its maker does when resellers charge something else", () => {
    const table = parseRateTable({
      "gmi/google/gemini-4-carbon": rate(1),
      "gemini/gemini-4-carbon": rate(2),
      "databricks/gemini-4-carbon": rate(3),
    });

    expect(lookupRate(table, "gemini-4-carbon")?.inputCostPerToken).toBe(2);
  });

  it("follows a renamed model to its new name", () => {
    const table = parseRateTable({
      "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
      "gemini/gemini-helium": rate(2),
      "example/lost": { alias_of: "example/gone" },
    });

    expect(lookupRate(table, "gemini-4-helium")?.inputCostPerToken).toBe(2);
    expect(lookupRate(table, "lost")).toBeNull();
  });

  it("prices a name that carries its effort at the model's rate", () => {
    const table = parseRateTable({
      "claude-fable-5-2": rate(1),
      "gpt-6.2-astra": rate(2),
      "example-high": rate(3),
      qwen5: rate(4),
    });

    expect(lookupRate(table, "claude-fable-5-2-high")?.inputCostPerToken).toBe(1);
    expect(lookupRate(table, "gpt-6-2-astra-xhigh")?.inputCostPerToken).toBe(2);
    expect(lookupRate(table, "example-high")?.inputCostPerToken).toBe(3);
    // Its own model, not one at an effort.
    expect(lookupRate(table, "qwen5-max")).toBeNull();
    expect(lookupRate(table, "swe-2-1-high")).toBeNull();
    expect(lookupRate(table, "opus-high")).toBeNull();
  });
});
