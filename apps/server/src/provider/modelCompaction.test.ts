import { describe, expect, it } from "vite-plus/test";
import { antigravityCompaction, claudeCompaction, codexCompaction } from "./modelCompaction.ts";

describe("compaction for a new session", () => {
  const cached = { slug: "astra", context_window: 272000, max_context_window: 872000 };
  it("uses the account's resolved Codex controls and never labels the default as an exact trigger", () => {
    const config = { model_context_window: 500000 };
    expect(codexCompaction(config, 272000, cached)).toEqual({ kind: "estimate", tokens: 450000 });
    expect(codexCompaction({}, undefined, cached)).toEqual({ kind: "estimate", tokens: 244800 });
    expect(codexCompaction({ model_context_window: 1000000 }, undefined, cached)).toEqual({
      kind: "estimate",
      tokens: 784800,
    });
    expect(codexCompaction({ ...config, model_auto_compact_token_limit: 300000 }, 272000)).toEqual({
      kind: "limit",
      tokens: 300000,
    });
    expect(codexCompaction({ model_auto_compact_token_limit: 300000 }, 272000)).toEqual({
      kind: "estimate",
      tokens: 244800,
    });
    expect(
      codexCompaction(
        {
          model_auto_compact_token_limit_scope: "body_after_prefix",
          model_auto_compact_token_limit: 150000,
        },
        272000,
      ),
    ).toEqual({
      kind: "body",
      tokens: 150000,
    });
    expect(codexCompaction({}, undefined)).toBeUndefined();
    expect(codexCompaction({ model_auto_compact_token_limit: -1 }, 272000)).toBeUndefined();
    expect(codexCompaction({ model_context_window: 0 }, 272000)).toBeUndefined();
  });
  it("distinguishes Claude's window override from its live trigger and respects disabled auto-compact", () => {
    const native = { compact: 512000 };
    expect(claudeCompaction("325000", native)).toEqual({ kind: "window", tokens: 325000 });
    expect(claudeCompaction("", native)).toEqual({ kind: "window", tokens: 512000 });
    expect(claudeCompaction("325000", { ...native, automatic: false })).toEqual({ kind: "off" });
    expect(claudeCompaction("", {})).toBeUndefined();
  });
});

describe("agy's own summary point", () => {
  it("is about 510K for a 1M window and unknown below that", () => {
    expect(antigravityCompaction(1_048_576)).toEqual({ kind: "estimate", tokens: 510_000 });
    expect(antigravityCompaction(200_000)).toBeUndefined();
    expect(antigravityCompaction(undefined)).toBeUndefined();
  });
});
