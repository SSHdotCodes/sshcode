import { describe, expect, it } from "vite-plus/test";

import { resolveNativeModel } from "./nativeModelDefaults.ts";
import type { ServerProviderModel } from "@t3tools/contracts";

const makeModel = (
  slug: string,
  name: string,
  aliases?: string[],
): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities: null,
  ...(aliases ? { aliases } : {}),
});

describe("resolveNativeModel", () => {
  const models: ServerProviderModel[] = [
    makeModel("gpt-4", "GPT-4"),
    makeModel("claude-sonnet", "Claude Sonnet", ["sonnet", "claude-sonnet-4"]),
    makeModel("gemini-pro", "Gemini Pro"),
  ];

  it("returns undefined when configured is undefined", () => {
    expect(resolveNativeModel(models, undefined)).toBeUndefined();
  });

  it("finds a model by exact slug match", () => {
    const result = resolveNativeModel(models, "gpt-4");
    expect(result?.slug).toBe("gpt-4");
    expect(result?.name).toBe("GPT-4");
  });

  it("finds a model by slug case-insensitively", () => {
    expect(resolveNativeModel(models, "GPT-4")?.slug).toBe("gpt-4");
    expect(resolveNativeModel(models, "Claude-Sonnet")?.slug).toBe("claude-sonnet");
  });

  it("finds a model by alias", () => {
    expect(resolveNativeModel(models, "sonnet")?.slug).toBe("claude-sonnet");
    expect(resolveNativeModel(models, "claude-sonnet-4")?.slug).toBe("claude-sonnet");
  });

  it("finds a model by alias case-insensitively", () => {
    expect(resolveNativeModel(models, "SONNET")?.slug).toBe("claude-sonnet");
    expect(resolveNativeModel(models, "Claude-Sonnet-4")?.slug).toBe("claude-sonnet");
  });

  it("returns undefined for unknown model", () => {
    expect(resolveNativeModel(models, "unknown-model")).toBeUndefined();
  });

  it("handles empty string configured value", () => {
    expect(resolveNativeModel(models, "")).toBeUndefined();
  });

  it("handles whitespace-only configured value", () => {
    expect(resolveNativeModel(models, "   ")).toBeUndefined();
  });

  it("trims whitespace from configured value", () => {
    expect(resolveNativeModel(models, "  gpt-4  ")?.slug).toBe("gpt-4");
  });

  it("strips a trailing bracketed note before matching", () => {
    expect(resolveNativeModel(models, "gpt-4 [some note]")?.slug).toBe("gpt-4");
    expect(resolveNativeModel(models, "GPT-4 [some note]")?.slug).toBe("gpt-4");
    expect(resolveNativeModel(models, "sonnet [some note]")?.slug).toBe("claude-sonnet");
  });

  it("handles unicode in configured value", () => {
    const unicodeModels = [makeModel("モデル-日本語", "モデル日本語")];
    expect(resolveNativeModel(unicodeModels, "モデル-日本語")?.slug).toBe("モデル-日本語");
  });

  it("prefers slug match over alias match", () => {
    const conflictModels = [
      makeModel("sonnet", "Sonnet Model"),
      makeModel("claude-sonnet", "Claude Sonnet", ["sonnet"]),
    ];
    const result = resolveNativeModel(conflictModels, "sonnet");
    expect(result?.slug).toBe("sonnet");
  });

  it("handles empty models array", () => {
    expect(resolveNativeModel([], "gpt-4")).toBeUndefined();
  });
});
