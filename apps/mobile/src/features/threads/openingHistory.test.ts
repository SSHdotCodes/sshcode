import { expect, it } from "vite-plus/test";
import { createOpeningHistoryFill } from "./openingHistory";

const page = {
  chat: "workstation-chat",
  cursor: "newest",
  messages: 0,
  contentLength: 204,
  viewport: 678,
};

it("fills a tool-only opening even when raw tool height estimates exceed the screen", () => {
  const fill = createOpeningHistoryFill();
  expect(fill({ ...page, contentLength: 2400 })).toBe(true);
  expect(fill(page)).toBe(false);
  expect(fill({ ...page, cursor: "one", messages: 1 })).toBe(true);
  expect(fill({ ...page, cursor: "two", messages: 1, contentLength: 1024 })).toBe(false);
  expect(fill({ ...page, cursor: "two", messages: 4 })).toBe(false);
});

it("does not chase an unbounded backlog, a repeated cursor or an unmeasured list", () => {
  const fill = createOpeningHistoryFill();
  expect(fill({ ...page, viewport: 0 })).toBe(false);
  expect(fill({ ...page, cursor: "" })).toBe(false);
  expect(fill(page)).toBe(true);
  expect(fill({ ...page, cursor: "2" })).toBe(true);
  expect(fill(page)).toBe(false);
  expect(fill({ ...page, cursor: "3" })).toBe(true);
  expect(fill({ ...page, cursor: "4" })).toBe(true);
  expect(fill({ ...page, cursor: "5" })).toBe(false);
  expect(fill({ ...page, chat: "mac-chat" })).toBe(true);
});
