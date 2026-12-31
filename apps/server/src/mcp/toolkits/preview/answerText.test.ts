import { expect, it } from "@effect/vitest";
import { McpSchema } from "effect/ai";

import { browserAnswerText, presentBrowserAnswer } from "./answerText.ts";

const tree = '- heading "Order form" [level=1]\n- button "Add item" [ref=e123456]';

it("writes a page as it is, after the short facts about it", () => {
  expect(
    browserAnswerText({
      url: "https://example.test/",
      title: "Order form",
      snapshotId: "cd642294-2",
      loading: true,
      omitted: ["page identity truncated"],
      tree,
    }),
  ).toBe(
    [
      "url: https://example.test/",
      "title: Order form",
      "snapshotId: cd642294-2",
      "loading: true",
      'omitted: ["page identity truncated"]',
      "tree:",
      tree,
    ].join("\n"),
  );
});

it("reads what an action changed like a snapshot, with what the action itself answered", () => {
  const changes = '@1 -1\n- button "Add item" [active] [ref=e123456]';
  expect(
    browserAnswerText({
      notice: "Page reloaded after restart.",
      page: { snapshotId: "cd642294-3", changes },
    }),
  ).toBe(`notice: Page reloaded after restart.\nsnapshotId: cd642294-3\nchanges:\n${changes}`);
});

it("unescapes a value only where that saves something", () => {
  const json = '{"items":["a","b"]}';
  expect(browserAnswerText({ value: json })).toBe(`value:\n${json}`);
  // A short text, a number and an object stay what they are, so the type stays clear.
  for (const value of ["1", 1, { items: ["a"] }, null])
    expect(browserAnswerText({ value })).toBeUndefined();
  expect(browserAnswerText({ page: { unchanged: true } })).toBeUndefined();
  expect(browserAnswerText(undefined)).toBeUndefined();
});

it("keeps the picture of an answer it writes as text, and drops the second copy", () => {
  const image = { type: "image" as const, data: new Uint8Array([1]), mimeType: "image/png" };
  const shown = presentBrowserAnswer(
    new McpSchema.CallToolResult({
      isError: false,
      structuredContent: { snapshotId: "a-1", tree },
      content: [{ type: "text", text: "{}" }, image],
    }),
  );
  expect(shown?.structuredContent).toBeUndefined();
  expect(shown?.content).toEqual([
    { type: "text", text: `snapshotId: a-1\ntree:\n${tree}` },
    image,
  ]);
});
