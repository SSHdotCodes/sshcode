import { expect, it } from "vite-plus/test";
import { threadSearchDetails } from "./ThreadSearchMatch";

it("dates the matching message, falling back to chat activity for a title hit", () => {
  const now = Date.parse("2026-10-03T10:00:00.000Z");
  const hit = {
    archived: true,
    messageCreatedAt: "2026-10-03T07:00:00.000Z",
    activityAt: "2026-10-03T09:50:00.000Z",
  };
  expect(threadSearchDetails(hit, "Studio", now)).toBe("Archived · 3h ago · Studio");
  expect(threadSearchDetails({ ...hit, messageCreatedAt: null }, undefined, now)).toBe(
    "Archived · 10m ago",
  );
  expect(threadSearchDetails({ messageCreatedAt: null }, "Desk", now)).toBe("Desk");
  expect(threadSearchDetails({ messageCreatedAt: null }, undefined, now)).toBe("");
});
