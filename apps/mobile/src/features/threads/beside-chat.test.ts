import { describe, it, expect } from "vite-plus/test";
import { besideMessages, besideQuote, droppedBeside } from "./beside-chat";
describe("a second chat in the primary column", () => {
  it("uses only visible chat messages and fills omitted bodies", () => {
    const rows = besideMessages({
      messages: [{ id: "a", text: "latest answer" }],
      visibleTurnItems: [
        {
          item: {
            type: "user_message",
            messageId: "u",
            createdBy: "user",
            creationSource: "client",
            text: "hello",
          },
        },
        {
          item: {
            type: "user_message",
            messageId: "x",
            createdBy: "user",
            creationSource: "server",
            text: "control",
          },
        },
        { item: { type: "reasoning", text: "hidden" } },
        { item: { type: "assistant_message", messageId: "a", text: "", streaming: true } },
      ],
    } as unknown as Parameters<typeof besideMessages>[0]);
    expect(rows.map((r) => [r.text, r.streaming])).toEqual([
      ["latest answer", true],
      ["hello", false],
    ]);
  });
  it("appends an attributed quote without altering the existing draft", () => {
    expect(besideQuote("draft", "abc", "Design", "first\nsecond")).toBe(
      "\n[Design](t3-thread://v1/abc)\n> first\n> second\n",
    );
  });
  it("requires a deliberate drag across the real column edge", () => {
    const frame = { right: 349, top: 44, bottom: 604 };
    expect(droppedBeside(408, 99, 140, frame)).toBe(true);
    expect(droppedBeside(348, 99, 140, frame)).toBe(false);
    expect(droppedBeside(366, 99, 14, frame)).toBe(false);
    expect(droppedBeside(408, 11, 135, frame)).toBe(false);
    expect(droppedBeside(408, 99, 140, null)).toBe(false);
  });
});
