import { describe, expect, it } from "vite-plus/test";

import {
  chatRowDetailsFor,
  chatRowDetailVisibility,
  toggleChatRowDetail,
} from "./chatRowDetails.ts";

describe("chat row details", () => {
  it("shows every detail until one is hidden", () => {
    const shown = chatRowDetailVisibility(undefined);
    expect(Object.values(shown).every(Boolean)).toBe(true);
    expect(chatRowDetailVisibility(["branch"]).branch).toBe(false);
    expect(chatRowDetailVisibility(["branch"]).changes).toBe(true);
  });

  it("ignores ids it does not know and keeps them when toggling", () => {
    expect(chatRowDetailVisibility(["later-detail"]).picture).toBe(true);
    expect(toggleChatRowDetail(["later-detail"], "picture", false)).toEqual([
      "picture",
      "later-detail",
    ]);
  });

  it("turns a detail back on", () => {
    expect(toggleChatRowDetail(["agent", "branch"], "branch", true)).toEqual(["agent"]);
  });

  it("offers each surface only the details its rows draw", () => {
    const phone = chatRowDetailsFor("phone").map((detail) => detail.id);
    expect(phone).toContain("preview");
    expect(phone).not.toContain("branch");
    const web = chatRowDetailsFor("web").map((detail) => detail.id);
    expect(web).toContain("changes");
    expect(web).toContain("preview");
    expect(web).toContain("agent");
  });
});
