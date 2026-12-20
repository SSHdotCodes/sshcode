import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { HarnessDefaultsPatch, HarnessDefaultsState } from "./harnessDefaults.ts";

const state = Schema.decodeUnknownSync(HarnessDefaultsState);
const patch = Schema.decodeUnknownSync(HarnessDefaultsPatch);

describe("harness defaults contracts", () => {
  it("accepts native-config defaults and per-instance model/option overrides", () => {
    expect(state({ harnesses: {} })).toEqual({ harnesses: {} });
    expect(
      state({
        defaultHarness: "codex",
        harnesses: { codex: { model: "gpt-6.1-sol", options: { reasoningEffort: "high" } } },
      }),
    ).toMatchObject({ defaultHarness: "codex" });
  });
  it("accepts a typed personal level or a dated reset but never lets a settings patch manufacture picker history", () => {
    const modelEfforts = {
      astra: { value: "persistent", pickedAt: 123 },
      neon: { value: null, pickedAt: 456 },
    };
    expect(state({ harnesses: {}, modelEfforts }).modelEfforts).toEqual(modelEfforts);
    expect(patch({ modelEfforts })).not.toHaveProperty("modelEfforts");
    for (const bad of [
      { value: "untrusted", pickedAt: 1 },
      { value: "high", pickedAt: -1 },
      { value: true, pickedAt: 1 },
    ]) {
      expect(() => state({ harnesses: {}, modelEfforts: { model: bad } })).toThrow();
    }
  });
  it("supports field resets, option resets and harness resets in patches", () => {
    expect(
      patch({
        defaultHarness: null,
        harnesses: { codex: { model: null, options: { reasoningEffort: null } }, claude: null },
      }),
    ).toMatchObject({ defaultHarness: null });
  });
  it("rejects malformed persisted values and empty model/option names", () => {
    for (const value of [
      { harnesses: { codex: { options: { effort: 3 } } } },
      { harnesses: { codex: { model: " " } } },
      { defaultHarness: "", harnesses: {} },
    ]) {
      expect(() => state(value)).toThrow();
    }
  });
});
