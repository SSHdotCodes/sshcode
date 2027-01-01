import { describe, expect, it } from "vite-plus/test";

import {
  describeSettingsReach,
  filterSettingsIndexSections,
  SETTINGS_INDEX_SECTIONS,
  settingsSearchMatch,
  visibleSettingsIndexSections,
} from "./settingsIndex.logic";

const IPHONE = {
  hasProject: false,
  hasCloud: true,
  isIos: true,
  isPad: false,
};

function ids(sections: ReturnType<typeof visibleSettingsIndexSections>) {
  return sections.flatMap((section) => section.entries.map((entry) => entry.id));
}

describe("settings landing rows", () => {
  it("keeps each row once", () => {
    const all = SETTINGS_INDEX_SECTIONS.flatMap((section) => section.entries.map((e) => e.id));
    expect(new Set(all).size).toBe(all.length);
  });

  it("shows platform and account rows only where they render", () => {
    const iphone = ids(visibleSettingsIndexSections(IPHONE));
    expect(iphone).toEqual(
      expect.arrayContaining(["keyboard", "microphone", "bottom-bar", "notifications", "account"]),
    );
    expect(iphone).not.toContain("project-overview");

    const ipad = ids(visibleSettingsIndexSections({ ...IPHONE, isPad: true }));
    expect(ipad).toContain("keyboard");
    expect(ipad).not.toContain("bottom-bar");

    const android = ids(visibleSettingsIndexSections({ ...IPHONE, isIos: false, hasCloud: false }));
    expect(android).not.toContain("keyboard");
    expect(android).not.toContain("notifications");
    expect(android).not.toContain("account");

    const withProject = visibleSettingsIndexSections({
      ...IPHONE,
      hasProject: true,
    });
    expect(withProject[0]?.title).toBe("Project");
  });
});

describe("settings landing search", () => {
  const sections = visibleSettingsIndexSections(IPHONE);
  const search = (query: string) => ids(filterSettingsIndexSections(query, sections));

  it("shows everything until something is typed", () => {
    expect(filterSettingsIndexSections("   ", sections)).toBe(sections);
  });

  it("finds common setup by the words people use", () => {
    expect(search("dark mode")).toEqual(["appearance"]);
    expect(search("pair")).toEqual(["environments"]);
    expect(search("add computer")).toEqual(["environments"]);
    expect(search("sign in")).toEqual(["provider-accounts", "account"]);
    expect(search("github")).toEqual(["source-control"]);
    expect(search("PUSH")).toEqual(["notifications"]);
  });

  it.each([
    ["link", ["environments"]],
    ["linked computers", ["environments"]],
    ["encryption", ["environments"]],
    ["api key", ["provider-accounts"]],
    ["steer", ["chats"]],
    ["queue", ["chats"]],
    ["folder", ["chats"]],
    ["bedside", ["appearance"]],
    ["word wrap", ["appearance"]],
    ["lock screen", ["notifications"]],
    ["new line", ["keyboard"]],
    ["cache", ["about"]],
  ])("finds the page with %s on it", (query, pages) => {
    expect(search(query)).toEqual(pages);
  });

  it("says which setting on a page matched, unless the page's name does", () => {
    const why = (query: string) => {
      const [entry] = filterSettingsIndexSections(query, sections).flatMap((s) => s.entries);
      return entry && settingsSearchMatch(query, entry);
    };
    expect(why("link")).toBe("Link chats, linked computers");
    expect(why("api key")).toBe("API keys");
    expect(why("bedside")).toBe("Bedside screen");
    expect(why("queue")).toBe("Queue");
    expect(why("notif")).toBeUndefined();
    expect(why("computers")).toBeUndefined();
    expect(why("")).toBeUndefined();
  });

  it("keeps matching rows under their own section", () => {
    const result = filterSettingsIndexSections("overview", visibleSettingsIndexSections(IPHONE));
    expect(result.map((section) => section.title)).toEqual(["More"]);
    const withProject = filterSettingsIndexSections(
      "overview",
      visibleSettingsIndexSections({ ...IPHONE, hasProject: true }),
    );
    expect(withProject.map((section) => section.title)).toEqual(["Project", "More"]);
  });

  it("sends a search for a setting the phone lacks to the page that says where it is", () => {
    const nitro = visibleSettingsIndexSections({ ...IPHONE, listsMacSettings: true });
    expect(ids(filterSettingsIndexSections("worktree cleanup", nitro))).toEqual(["mac-only"]);
    expect(search("worktree cleanup")).toEqual([]);
  });

  it("returns no sections when nothing matches", () => {
    expect(filterSettingsIndexSections("qwertyuiop", sections)).toEqual([]);
  });
});

describe("describeSettingsReach", () => {
  it("names the environments a change is written to", () => {
    expect(describeSettingsReach({ environmentLabels: [], projectLabel: null })).toBe(
      "No computer connected",
    );
    expect(describeSettingsReach({ environmentLabels: ["Mac"], projectLabel: null })).toBe(
      "Computer settings are saved on Mac",
    );
    expect(
      describeSettingsReach({ environmentLabels: ["Mac", "Workstation"], projectLabel: "Website" }),
    ).toBe("Computer settings are saved for Website on Mac and Workstation");
    expect(
      describeSettingsReach({
        environmentLabels: ["Mac", "Workstation", "Pi", "Laptop"],
        projectLabel: null,
      }),
    ).toBe("Computer settings are saved on Mac, Workstation and 2 more");
  });
});
