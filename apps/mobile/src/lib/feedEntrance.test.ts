import { describe, expect, it } from "vite-plus/test";

import { assistantRowEnters } from "./feedEntrance";

describe("assistantRowEnters", () => {
  const now = Date.parse("2026-11-29T12:00:10.000Z");

  it("fades in a reply that lands whole", () => {
    expect(assistantRowEnters({ createdAt: "2026-11-29T12:00:09.000Z" }, now)).toBe(true);
  });

  it("never fades in a streaming reply, whose first paragraph can fill the feed", () => {
    expect(
      assistantRowEnters({ createdAt: "2026-11-29T12:00:09.000Z", streaming: true }, now),
    ).toBe(false);
  });

  it("does not replay the entrance for an old row that remounts", () => {
    expect(assistantRowEnters({ createdAt: "2026-11-29T12:00:00.000Z" }, now)).toBe(false);
  });
});
