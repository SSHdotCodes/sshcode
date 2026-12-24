import { describe, expect, it } from "vite-plus/test";

import { plainLogLine } from "./logLine.ts";

describe("plainLogLine", () => {
  it("reads the message out of a JSON log line, whole or cut short", () => {
    const line =
      '{"time":"2026-12-22T22:19:03Z","level":"info","msg":"Posted \\"GPT\\"\\nto X","n":2}';
    expect(plainLogLine(line)).toBe('Posted "GPT" to X');
    expect(plainLogLine(line.slice(0, line.indexOf("nto X") - 1))).toBe('Posted "GPT"');
    expect(plainLogLine(line.slice(0, 45))).toBe("");
    expect(plainLogLine('{"time":"2026-12-22T22:19:03Z","n":2}')).toBe("");
  });

  it("leaves other lines alone", () => {
    for (const line of ["epoch 9", "[12:00] done", "{x} was set", ""])
      expect(plainLogLine(line)).toBe(line);
  });
});
