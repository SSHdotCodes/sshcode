import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { namedModels } from "./namedModels.ts";

const harness = (...models: ReadonlyArray<readonly [slug: string, name: string]>) =>
  ({ models: models.map(([slug, name]) => ({ slug, name })) }) as unknown as ServerProvider;

const providers = [
  harness(
    ["claude-opus-5-6", "Opus 5.6"],
    ["claude-sonnet-5-6", "Sonnet 5.6"],
    ["claude-haiku-5-5-20261001", "Haiku 5.5"],
  ),
  harness(["gpt-6.3-astra", "GPT-6.3 Astra"], ["gpt-6.2-sol", "GPT-6.2 Sol"]),
  harness(
    ["gemini-4-neon", "Gemini 4 Neon"],
    ["gemini-4-helium", "Gemini 4 Helium"],
    ["claude-opus-5-6-thinking", "Claude Opus 5.6 (Thinking)"],
  ),
  harness(["Qwen-Ambassador/Qwen4-Max", "Qwen4 Max"], ["swe-2-1", "SWE-2.1"]),
  harness(["z-ai/glm-5.3", "GLM 5.3"], ["z-ai/glm-5.3-flash", "GLM 5.3 Flash"]),
  harness(["gemini-carbon", "Gemini Carbon"], ["opus", "Opus"]),
  harness(["qwen3.8-27b", "Qwen3.8 27B"], ["qwen3.8-max", "Qwen3.8 Max"]),
];

const listed = (names: string[], catalog: ServerProvider[]) => {
  const { includes, unknown } = namedModels(names, catalog);
  const matches = catalog.flatMap(({ models }) => models.filter(includes));
  return { slugs: new Set(matches.map((m) => m.slug)), unknown };
};

describe("namedModels", () => {
  it.each([
    ["opus 5.6", ["claude-opus-5-6", "claude-opus-5-6-thinking"]],
    ["Claude Opus 5.6", ["claude-opus-5-6", "claude-opus-5-6-thinking"]],
    ["sonnet 5.6", ["claude-sonnet-5-6"]],
    ["haiku 5.5", ["claude-haiku-5-5-20261001"]],
    ["6.3 astra", ["gpt-6.3-astra"]],
    ["gpt-6.3-astra", ["gpt-6.3-astra"]],
    ["qwen4 max (via magicubes)", ["Qwen-Ambassador/Qwen4-Max"]],
    ["SWE 2.1", ["swe-2-1"]],
    ["Gemini 4.0 Helium", ["gemini-4-helium"]],
    // The model itself rather than its Flash; a size is no version.
    ["GLM 5.3", ["z-ai/glm-5.3"]],
    ["qwen 3.8 27b", ["qwen3.8-27b"]],
    // A catalog may leave the number out, when no other of that name has one.
    ["Gemini 4 Carbon", ["gemini-carbon"]],
    // A line without a member stands for all of it.
    ["Gemini 4", ["gemini-4-neon", "gemini-4-helium"]],
  ])("finds %s", (name, slugs) => {
    expect(listed([name], providers)).toEqual({ slugs: new Set(slugs), unknown: [] });
  });

  it("never takes another version, or a maker alone, for a model", () => {
    const names = ["opus 5", "opus 5.7", "astra 6", "claude", "GPT", "", "banana"];
    expect(listed(names, providers)).toEqual({ slugs: new Set(), unknown: names });
  });

  it("matches an account's alias to the release it runs, without guessing versions", () => {
    const local = harness(["fast", "My fast model"]);
    const aliased = {
      ...local,
      models: [{ ...local.models[0]!, aliasFor: "claude-opus-5-6" }],
    };
    const unversioned = harness(["opus", "Opus"], ["gemini-helium", "Gemini Helium"]);
    expect.soft(listed(["Opus 5.6"], [aliased])).toEqual({
      slugs: new Set(["fast"]),
      unknown: [],
    });
    expect.soft(listed(["Opus 5.7", "Gemini 5 Helium"], [unversioned])).toEqual({
      slugs: new Set(),
      unknown: ["Opus 5.7", "Gemini 5 Helium"],
    });
    expect(listed(["Opus", "Gemini 4 Helium"], [unversioned]).slugs).toEqual(
      new Set(["opus", "gemini-helium"]),
    );
  });
});
