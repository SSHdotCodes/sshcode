import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ThreadTokenUsageSnapshot, TurnTokenUsage, UserInputQuestion } from "./providerRuntime.ts";

describe("what the engine still reads from the provider contract", () => {
  it("requires input and output totals for complete turn usage", () => {
    const decode = Schema.decodeUnknownSync(TurnTokenUsage);
    const usage = { usageStatus: "complete", usageScope: "main_agent", hasSubagents: false };
    expect(() => decode(usage)).toThrow();
    expect(decode({ ...usage, inputTokens: 10, outputTokens: 2 })).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
    });
    expect(decode({ ...usage, usageStatus: "partial" }).usageStatus).toBe("partial");
  });

  it("decodes structured questions", () => {
    const question = Schema.decodeUnknownSync(UserInputQuestion)({
      id: "sandbox_mode",
      header: "Sandbox",
      question: "Which mode should be used?",
      options: [
        { label: "workspace-write", description: "Allow edits in workspace only" },
        { label: "danger-full-access", description: "Allow unrestricted access" },
      ],
    });
    expect(question.id).toBe("sandbox_mode");
    expect(question.options).toHaveLength(2);
  });

  it("decodes normalized thread token usage snapshots", () => {
    const usage = { usedTokens: 31251, maxTokens: 200000, toolUses: 25, durationMs: 43567 };
    expect(Schema.decodeUnknownSync(ThreadTokenUsageSnapshot)(usage)).toEqual(usage);
  });
});
