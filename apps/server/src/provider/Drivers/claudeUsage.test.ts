import { describe, expect, it } from "@effect/vitest";

import { parseClaudeLine } from "./claudeUsage.ts";

/** Shaped after a real Claude Code assistant record. */
function claudeLine(overrides: {
  messageId: string;
  contentType: string;
  model?: string;
  outputTokens?: number;
  speed?: string;
}): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-07T04:05:13.944Z",
    sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
    cwd: "/home/theo/project",
    message: {
      id: overrides.messageId,
      role: "assistant",
      model: overrides.model ?? "claude-fable-5",
      content: [{ type: overrides.contentType }],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 66818,
        cache_read_input_tokens: 1000,
        output_tokens: overrides.outputTokens ?? 286,
        ...(overrides.speed === undefined ? {} : { speed: overrides.speed }),
      },
    },
  });
}

describe("parseClaudeLine", () => {
  it("extracts token totals and a dedupe key", () => {
    const record = parseClaudeLine(claudeLine({ messageId: "msg_1", contentType: "text" }));

    expect(record).not.toBeNull();
    expect(record?.provider).toBe("claude");
    expect(record?.model).toBe("claude-fable-5");
    expect(record?.totals).toEqual({
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 66818,
      outputTokens: 286,
      reasoningTokens: 0,
    });
    expect(record?.dedupeKey).toBe("msg_1:");
    expect(record?.speed).toBe("standard");
  });

  it("marks fast-mode requests", () => {
    const line = (speed: string) =>
      parseClaudeLine(claudeLine({ messageId: "msg_1", contentType: "text", speed }));

    expect(line("fast")?.speed).toBe("fast");
    expect(line("standard")?.speed).toBe("standard");
  });

  it("gives every content block of one message the same dedupe key", () => {
    // SSHCode writes one record per content block, each repeating the parent
    // message's full usage. Summing them would overcount ~2.4x on real data.
    const text = parseClaudeLine(claudeLine({ messageId: "msg_2", contentType: "text" }));
    const toolUse = parseClaudeLine(claudeLine({ messageId: "msg_2", contentType: "tool_use" }));

    expect(text?.dedupeKey).toBe(toolUse?.dedupeKey);
    expect(text?.totals).toEqual(toolUse?.totals);
  });

  it("tells hour-long cache writes from five-minute ones", () => {
    const line = (lifetimes: unknown) => {
      const row = JSON.parse(claudeLine({ messageId: "msg_1", contentType: "text" }));
      row.message.usage.cache_creation = lifetimes;
      return parseClaudeLine(JSON.stringify(row));
    };
    const main = line({ ephemeral_1h_input_tokens: 66818, ephemeral_5m_input_tokens: 0 });
    expect(main?.hourCacheCreationTokens).toBe(66818);
    expect(main?.totals.cacheCreationTokens).toBe(66818);
    // Subagents and API keys write five-minute entries; older logs do not say.
    for (const other of [{ ephemeral_1h_input_tokens: 0 }, null, undefined])
      expect(line(other)).not.toHaveProperty("hourCacheCreationTokens");
  });

  it("ignores records that are not assistant messages", () => {
    expect(parseClaudeLine(JSON.stringify({ type: "user", message: {} }))).toBeNull();
    expect(parseClaudeLine("not json")).toBeNull();
  });
});
