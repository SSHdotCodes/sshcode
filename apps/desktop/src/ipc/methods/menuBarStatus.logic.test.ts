import { describe, expect, it } from "vite-plus/test";

import {
  MENU_BAR_ROWS,
  menuBarEntries,
  menuBarTitle,
  menuBarTooltip,
  type MenuBarStatus,
} from "./menuBarStatus.logic.ts";

const chat = (index: number, title = `Chat ${index}`) => ({
  environmentId: "env",
  threadId: `thread-${index}`,
  title,
});
const status = (patch: Partial<MenuBarStatus> = {}): MenuBarStatus => ({
  needsYou: [],
  needsYouCount: 0,
  working: [],
  workingCount: 0,
  limits: [],
  ...patch,
});

describe("menu bar status", () => {
  it("counts every chat even when the list is cut short", () => {
    const many = Array.from({ length: 12 }, (_, index) => chat(index));
    const value = status({ needsYou: many, needsYouCount: 15 });
    const entries = menuBarEntries(value, "SSHCode");
    expect(entries.filter((entry) => entry.kind === "chat")).toHaveLength(MENU_BAR_ROWS);
    expect(entries).toContainEqual({ kind: "note", label: `+${15 - MENU_BAR_ROWS} more` });
    expect(menuBarTitle(value)).toBe("15");
    expect(menuBarTooltip(value, "SSHCode")).toBe("SSHCode: 15 chats need you");
  });

  it("keeps labels to one short line", () => {
    const entries = menuBarEntries(
      status({ working: [chat(1, `  Rename\n the   thing ${"x".repeat(80)}`), chat(2, "  ")] }),
      "SSHCode",
    );
    const labels = entries.flatMap((entry) => (entry.kind === "chat" ? [entry.label] : []));
    expect(labels[0]).toMatch(/^Rename the thing x+…$/);
    expect(labels[0]).toHaveLength(60);
    expect(labels[1]).toBe("Untitled chat");
    expect(menuBarTooltip(status({ working: [chat(1)], needsYou: [chat(2)] }), "App")).toBe(
      "App: 1 chat needs you, 1 working",
    );
  });
});
