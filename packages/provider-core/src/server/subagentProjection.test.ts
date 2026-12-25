import { describe, expect, it } from "vite-plus/test";

import { subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("leaves a secret of the task out, also when the title is cut inside it", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    expect(subagentThreadTitle({ parentTitle: "Lead", prompt: `Push with ${token} to main` })).toBe(
      "Push with [REDACTED] to main",
    );
    const cut = subagentThreadTitle({
      parentTitle: "Lead",
      prompt: `${"Look at the server. ".repeat(3)}${token}`,
    });
    expect(cut).not.toContain("ghp_");
  });

  it("keeps an ordinary task and names an empty one after its lead", () => {
    expect(
      subagentThreadTitle({ parentTitle: "Lead", prompt: "Fix the token refresh: port 8080" }),
    ).toBe("Fix the token refresh: port 8080");
    expect(subagentThreadTitle({ parentTitle: "Lead", prompt: " ", ordinal: 2 })).toBe(
      "Lead subagent 2",
    );
  });
});
