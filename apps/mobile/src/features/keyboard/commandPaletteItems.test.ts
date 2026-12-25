import { describe, expect, it } from "vite-plus/test";

import {
  filterCommandPaletteItems,
  nextPaletteIndex,
  type CommandPaletteItem,
} from "./commandPaletteItems";

function item(
  key: string,
  title: string,
  kind: CommandPaletteItem["kind"],
  searchTerms: string[] = [],
): CommandPaletteItem {
  return { key, title, kind, searchTerms, run: () => {} };
}

const items = [
  item("new", "New thread in…", "action", ["project", "create"]),
  item("settings", "Open settings", "action", ["preferences"]),
  item("project", "Mobile app", "project", ["/workspaces/mobile", "new thread"]),
  item("siva:one", "Keyboard shortcuts", "thread", ["Mobile app", "Siva"]),
  item("mac:one", "Mobile app", "thread", ["Mac"]),
];
const emptyMatches = new Map();

describe("filterCommandPaletteItems", () => {
  it("shows actions and recent threads in their original order when the query is empty", () => {
    expect(filterCommandPaletteItems(items, "", emptyMatches).map((item) => item.key)).toEqual([
      "new",
      "settings",
      "siva:one",
      "mac:one",
    ]);
  });

  it("matches query tokens across titles and metadata and ranks exact titles first", () => {
    expect(
      filterCommandPaletteItems(items, " MOBILE app ", emptyMatches).map((item) => item.key),
    ).toEqual(["project", "mac:one", "siva:one"]);
    expect(
      filterCommandPaletteItems(items, "siva keyboard", emptyMatches).map((item) => item.key),
    ).toEqual(["siva:one"]);
  });

  it("supports the desktop actions-only prefix and action aliases", () => {
    expect(filterCommandPaletteItems(items, ">", emptyMatches).map((item) => item.key)).toEqual([
      "new",
      "settings",
    ]);
    expect(
      filterCommandPaletteItems(items, "> preferences", emptyMatches).map((item) => item.key),
    ).toEqual(["settings"]);
    expect(
      filterCommandPaletteItems(items, "> new thread", emptyMatches).map((item) => item.key),
    ).toEqual(["new"]);
  });

  it("includes server content matches scoped to the correct environment, except in actions-only mode", () => {
    const matches = new Map([
      ["siva:one", {}],
      ["project", {}],
    ]);
    expect(
      filterCommandPaletteItems(items, "message content", matches).map((item) => item.key),
    ).toEqual(["siva:one"]);
    expect(filterCommandPaletteItems(items, "> message content", matches)).toEqual([]);
  });
});

it("puts a live chat above the archived chat it moved from", () => {
  const chats = [
    { ...item("mac:live", "Moss report", "thread"), movedFrom: "tower:middle" },
    item("mac:other", "Moss notes", "thread"),
    { ...item("mac:first", "Moss report", "thread"), movedTo: "tower:middle" },
  ];
  const matches = new Map([
    ["mac:first", { literal: true, about: true, matchStrength: 3 }],
    ["mac:other", { literal: true, about: true, matchStrength: 2 }],
    ["mac:live", { literal: true, about: true, matchStrength: 1 }],
  ]);
  expect(filterCommandPaletteItems(chats, "moss", matches).map(({ key }) => key)).toEqual([
    "mac:live",
    "mac:first",
    "mac:other",
  ]);
});

describe("nextPaletteIndex", () => {
  it("wraps arrow navigation in both directions and handles empty results", () => {
    expect(nextPaletteIndex(0, -1, 3)).toBe(2);
    expect(nextPaletteIndex(2, 1, 3)).toBe(0);
    expect(nextPaletteIndex(0, 1, 3)).toBe(1);
    expect(nextPaletteIndex(0, -1, 0)).toBe(0);
    expect(nextPaletteIndex(0, 1, 0)).toBe(0);
  });
});

it("uses server title strength and the local phrase score before recency", () => {
  const threads = [
    {
      ...item("workspace", "Recent work", "thread", ["Black Hole"]),
      searchAboutTerms: ["Black Hole"],
      activityAt: "2026-12-02",
    },
    { ...item("message", "Newest mention", "thread"), activityAt: "2026-12-03" },
    { ...item("title", "Build a Black Hole Simulation", "thread"), activityAt: "2026-12-01" },
    { ...item("corrected", "Black Hloe", "thread"), activityAt: "2026-12-01" },
  ];
  const matches = new Map([
    ["corrected", { about: true, matchStrength: 3 }],
    ["message", { about: false, matchStrength: 1 }],
  ]);
  expect(filterCommandPaletteItems(threads, "black hole", matches).map(({ key }) => key)).toEqual([
    "title",
    "corrected",
    "workspace",
    "message",
  ]);
});

it("ranks literal message matches ahead of workspace and meaning matches", () => {
  const threads = [
    { ...item("workspace", "Recent work", "thread"), searchAboutTerms: ["blur"] },
    item("meaning", "Image effects", "thread"),
    item("closest", "Hiding faces", "thread"),
    item("message", "Build Prompt Based Image Redaction App", "thread"),
  ];
  const matches = new Map([
    ["meaning", { literal: false, matchStrength: 0, closeness: 36 }],
    ["closest", { literal: false, matchStrength: 0, closeness: 40 }],
    ["message", { literal: true, matchStrength: 1 }],
  ]);
  expect(filterCommandPaletteItems(threads, "blur", matches).map(({ key }) => key)).toEqual([
    "message",
    "workspace",
    "closest",
    "meaning",
  ]);
});

it("ranks the BetterWright title first and uses activity for passing matches", () => {
  const results = filterCommandPaletteItems(
    [
      {
        ...item("fifteen-minutes", "Earlier discussion", "thread"),
        activityAt: "2026-11-27T11:45:00.000Z",
      },
      {
        ...item("old-title", "Review and Fix BetterWright Issues", "thread"),
        activityAt: "2026-10-20T12:00:00.000Z",
      },
      {
        ...item("wanted", "Review Pi Prompt Parts Change", "thread"),
        activityAt: "2026-11-25T12:00:00.000Z",
      },
      item("nine-minutes", "Recent discussion", "thread"),
    ],
    "betterwright",
    new Map([
      ["wanted", { about: true }],
      ["fifteen-minutes", { about: false }],
      ["nine-minutes", { about: false, activityAt: "2026-11-27T11:51:00.000Z" }],
    ]),
  );
  expect(results.map((row) => row.key)).toEqual([
    "old-title",
    "wanted",
    "nine-minutes",
    "fifteen-minutes",
  ]);
});
