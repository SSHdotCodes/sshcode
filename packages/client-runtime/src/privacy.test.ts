import { describe, expect, it } from "vite-plus/test";

import { displayThreadTitle, privacyLabel } from "./privacy.ts";

describe("displayThreadTitle", () => {
  it("renames the default thread title to New chat", () => {
    expect(displayThreadTitle("New thread")).toBe("New chat");
    expect(displayThreadTitle("My chat")).toBe("My chat");
    expect(displayThreadTitle("")).toBe("");
  });
});

describe("privacyLabel", () => {
  it("returns the plain label when privacy is off, renaming default chat titles", () => {
    expect(privacyLabel(false, "Chat", "id-1", "New thread")).toBe("New chat");
    expect(privacyLabel(false, "Chat", "id-1", "My chat")).toBe("My chat");
    expect(privacyLabel(false, "Project", "id-1", "My project")).toBe("My project");
    expect(privacyLabel(false, "Folder", "id-1", "New thread")).toBe("New thread");
  });

  it("produces stable aliases per kind and identity when privacy is on", () => {
    expect(privacyLabel(true, "Chat", "id-1", "Label")).toBe("Chat 1s9o8bc");
    expect(privacyLabel(true, "Project", "id-1", "Label")).toBe("Project 12syjyn");
    expect(privacyLabel(true, "Computer", "id-1", "Label")).toBe("Computer 1u15w15");
    expect(privacyLabel(true, "Tab", "id-1", "Label")).toBe("Tab 17g2gvp");
    expect(privacyLabel(true, "Branch", "id-1", "Label")).toBe("Branch 1heus56");
    expect(privacyLabel(true, "Folder", "id-1", "Label")).toBe("Folder 0r3gj8y");
  });

  it("is deterministic and ignores the display label when privacy is on", () => {
    const first = privacyLabel(true, "Chat", "id-1", "A");
    expect(privacyLabel(true, "Chat", "id-1", "A")).toBe(first);
    expect(privacyLabel(true, "Chat", "id-1", "B")).toBe(first);
    expect(privacyLabel(true, "Chat", "id-2", "A")).not.toBe(first);
  });

  it("keeps a public forge but no account path or private host", () => {
    for (const host of ["github.com", "gitlab.com", "https://bitbucket.org/"]) {
      expect(privacyLabel(true, "Site", host, host)).toBe(host);
    }
    for (const site of ["github.com/example", "gitlab.com.example.invalid"]) {
      expect(privacyLabel(true, "Site", site, site)).toMatch(/^Site /);
    }
  });

  it("hashes unicode, empty and long identities", () => {
    expect(privacyLabel(true, "Chat", "üñïçø😀", "Label")).toBe("Chat 1ni7wbd");
    expect(privacyLabel(true, "Chat", "", "Label")).toBe("Chat 0f7iyqr");
    expect(privacyLabel(true, "Chat", "x".repeat(500), "Label")).toBe("Chat 1q57pub");
  });

  it("always pads the alias to seven base36 characters", () => {
    for (const kind of ["Chat", "Project", "Computer", "Tab", "Branch", "Folder"] as const) {
      expect(privacyLabel(true, kind, "id-1", "Label")).toMatch(
        new RegExp(`^${kind} [0-9a-z]{7}$`),
      );
    }
  });
});
