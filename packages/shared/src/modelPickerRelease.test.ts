import { describe, expect, it } from "vite-plus/test";

import {
  comparePickerReleases,
  pickerNameFromId,
  pickerRelease,
  pickerReleaseId,
} from "./modelPickerRelease.ts";

describe("pickerReleaseId", () => {
  it("strips a date snapshot suffix from a numbered id", () => {
    expect(pickerReleaseId("gpt-4o-2024-05-13")).toBe("gpt-4o");
    expect(pickerReleaseId("gpt-4o-2024")).toBe("gpt-4o");
    expect(pickerReleaseId("gpt-4o@2024-05-13")).toBe("gpt-4o");
  });

  it("keeps a year suffix on an unnumbered name, which may itself be a product", () => {
    expect(pickerReleaseId("abc-2024")).toBe("abc-2024");
    expect(pickerReleaseId("abc@2024-01-02")).toBe("abc@2024-01-02");
    expect(pickerReleaseId("abc-rev-12")).toBe("abc-rev-12");
    expect(pickerReleaseId("abc-build-3")).toBe("abc-build-3");
    expect(pickerReleaseId("mistral-large-2407")).toBe("mistral-large-2407");
  });

  it("normalizes the deepseek-v41 spelling", () => {
    expect(pickerReleaseId("deepseek-v41")).toBe("deepseek-v4-1");
    expect(pickerReleaseId("deepseek-v4-1")).toBe("deepseek-v4-1");
    expect(pickerReleaseId("deepseek-v4")).toBe("deepseek-v4");
  });

  it("drops a zero patch suffix", () => {
    expect(pickerReleaseId("glm-4-0")).toBe("glm-4");
    expect(pickerReleaseId("model-3-0")).toBe("model-3");
    expect(pickerReleaseId("model-3-0-1")).toBe("model-3");
    expect(pickerReleaseId("model-3-0-12")).toBe("model-3");
    expect(pickerReleaseId("model-3-0-preview")).toBe("model-3-preview");
  });

  it("leaves ids without a snapshot or zero patch alone", () => {
    expect(pickerReleaseId("abc")).toBe("abc");
    expect(pickerReleaseId("")).toBe("");
    expect(pickerReleaseId("qwen-2.5-7b")).toBe("qwen-2.5-7b");
    expect(pickerReleaseId("qwen-2-5-7b")).toBe("qwen-2-5-7b");
    expect(pickerReleaseId("abc-123")).toBe("abc-123");
  });
});

describe("pickerNameFromId", () => {
  it("keeps the capitalization of known brands", () => {
    expect(pickerNameFromId("gpt-4o")).toBe("GPT 4o");
    expect(pickerNameFromId("qwen-2.5-7b")).toBe("Qwen 2.5 7B");
    expect(pickerNameFromId("deepseek-v4-1")).toBe("DeepSeek V4.1");
    expect(pickerNameFromId("glm-4-5")).toBe("GLM 4.5");
    expect(pickerNameFromId("swe-1")).toBe("SWE 1");
    expect(pickerNameFromId("minimax-m2")).toBe("MiniMax M2");
    expect(pickerNameFromId("mistral-large-2407")).toBe("Mistral Large 2407");
    expect(pickerNameFromId("openai-gpt-4o")).toBe("OpenAI GPT 4o");
    expect(pickerNameFromId("kimi-k2")).toBe("Kimi K2");
  });

  it("uppercases size words and capitalizes other words", () => {
    expect(pickerNameFromId("abc")).toBe("Abc");
    expect(pickerNameFromId("model-35b")).toBe("Model 35B");
  });

  it("turns a dash minor version into a dot", () => {
    expect(pickerNameFromId("glm-4-5")).toBe("GLM 4.5");
    expect(pickerNameFromId("deepseek-v4-1")).toBe("DeepSeek V4.1");
  });

  it("returns an empty string for an empty id", () => {
    expect(pickerNameFromId("")).toBe("");
  });
});

describe("pickerRelease", () => {
  it("marks Adaptive as a router and Fusion pairs after normal rows", () => {
    expect(pickerRelease("Adaptive", "adaptive").kind).toBe(-1);
    expect(pickerRelease("Fusion (X)", "fusion-x").kind).toBe(1);
    expect(pickerRelease("GPT-4o", "gpt-4o").kind).toBe(0);
  });

  it("parses the release date and falls back to 0 for an invalid one", () => {
    expect(pickerRelease("Claude Sonnet 4", "claude-sonnet-4", "2026-01-01").date).toBe(
      Date.parse("2026-01-01"),
    );
    expect(pickerRelease("Claude Sonnet 4", "claude-sonnet-4", "not-a-date").date).toBe(0);
    expect(pickerRelease("Claude Sonnet 4", "claude-sonnet-4").date).toBe(0);
  });

  it("extracts the version and skips model sizes", () => {
    expect(pickerRelease("GPT-4o", "gpt-4o").version).toBe(400);
    expect(pickerRelease("Qwen 2.5 7B", "qwen-2.5-7b").version).toBe(205);
    expect(pickerRelease("K3.1", "k3-1").version).toBe(301);
    expect(pickerRelease("Model 35B", "model-35b").version).toBe(0);
    expect(pickerRelease("Model 2024", "model").version).toBe(0);
    expect(pickerRelease("No version", "noversion").version).toBe(0);
  });

  it("skips date snapshots in the display name", () => {
    expect(pickerRelease("Model 2024-05-13", "model").version).toBe(0);
    expect(pickerRelease("2024-05-13", "model").version).toBe(0);
    expect(pickerRelease("Model 2024-05", "model").version).toBe(0);
    expect(pickerRelease("Model 35B 2024-05-13", "model-35b").version).toBe(0);
    expect(pickerRelease("Claude 2024-05-13", "claude").version).toBe(0);
    expect(pickerRelease("GPT-4o-2024-05-13", "gpt-4o").version).toBe(400);
    expect(pickerRelease("Model 2024", "model").version).toBe(0);
  });

  it("falls back to the id-derived name when the display name has no version", () => {
    expect(pickerRelease("Custom name", "qwen-2.5-7b").version).toBe(205);
    expect(pickerRelease("No version", "gpt-4o").version).toBe(400);
  });

  it("ranks tiers from large to nano", () => {
    expect(pickerRelease("GPT-4o large", "gpt-4o-large").tier).toBe(1);
    expect(pickerRelease("GPT-4o pro", "gpt-4o-pro").tier).toBe(1);
    expect(pickerRelease("Claude Sonnet 4", "claude-sonnet-4").tier).toBe(2);
    expect(pickerRelease("GPT-4o medium", "gpt-4o-medium").tier).toBe(2);
    expect(pickerRelease("GPT-4o mini", "gpt-4o-mini").tier).toBe(3);
    expect(pickerRelease("GPT-4o flash", "gpt-4o-flash").tier).toBe(3);
    expect(pickerRelease("GPT-4o nano", "gpt-4o-nano").tier).toBe(4);
    expect(pickerRelease("GPT-4o", "gpt-4o").tier).toBe(1);
  });
});

describe("comparePickerReleases", () => {
  it("orders routers before normal rows and Fusion pairs after them", () => {
    const adaptive = pickerRelease("Adaptive", "adaptive");
    const fusion = pickerRelease("Fusion (X)", "fusion-x");
    const normal = pickerRelease("GPT-4o", "gpt-4o");
    expect(comparePickerReleases(adaptive, normal)).toBeLessThan(0);
    expect(comparePickerReleases(normal, adaptive)).toBeGreaterThan(0);
    expect(comparePickerReleases(fusion, normal)).toBeGreaterThan(0);
    expect(comparePickerReleases(normal, fusion)).toBeLessThan(0);
  });

  it("prefers the newer release date", () => {
    const older = pickerRelease("GPT-4o", "gpt-4o", "2026-01-01");
    const newer = pickerRelease("GPT-5", "gpt-5", "2026-02-01");
    expect(comparePickerReleases(older, newer)).toBeGreaterThan(0);
    expect(comparePickerReleases(newer, older)).toBeLessThan(0);
  });

  it("prefers the higher version, then the better tier", () => {
    const v4 = pickerRelease("GPT-4o", "gpt-4o");
    const v5 = pickerRelease("GPT-5", "gpt-5");
    expect(comparePickerReleases(v4, v5)).toBeGreaterThan(0);
    expect(comparePickerReleases(v5, v4)).toBeLessThan(0);
    const mini = pickerRelease("GPT-4o mini", "gpt-4o-mini");
    expect(comparePickerReleases(v4, mini)).toBeLessThan(0);
    expect(comparePickerReleases(mini, v4)).toBeGreaterThan(0);
    expect(comparePickerReleases(v4, pickerRelease("GPT-4o", "gpt-4o"))).toBe(0);
  });
});
