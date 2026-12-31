import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import type { Project, Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildBrowseGroups,
  buildRootGroups,
  buildCommandPaletteProjectMetadata,
  buildCommandPaletteRows,
  buildProjectActionItems,
  buildThreadActionItems,
  buildLinkedThreadActionItems,
  enumerateCommandPaletteItems,
  filterPinnedBrowseEntries,
  filterCommandPaletteGroups,
  findHighlightedCommandPaletteItem,
  reduceCommandPaletteUiState,
  threadsForSecondPane,
  withThreadContentSearchMatches,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "./CommandPalette.logic";

describe("fuzzy chat title search", () => {
  const item = (
    value: string,
    title: string,
    searchRecency: number,
    context = "",
  ): CommandPaletteActionItem => ({
    kind: "action",
    value,
    title,
    searchTerms: [title, context],
    searchRecency,
    icon: null,
    run: async () => {},
  });
  const search = (items: CommandPaletteActionItem[], query: string) =>
    filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    }).flatMap((group) => group.items);

  it("reuses the visible chat ranking while rendering the next keystroke", () => {
    const context = vi.fn(() => ["Export"]);
    const notes = {
      ...item("notes", "Release notes", 1),
      get searchAboutTerms() {
        return context();
      },
    };
    const chats = [notes];
    expect(search(chats, "exp")).toEqual([notes]);
    expect(search(chats, "expr")).toEqual([]);
    context.mockClear();
    expect(search(chats, "exp")).toEqual([notes]);
    expect(context).not.toHaveBeenCalled();
    // A fresh set of results must be ranked even for the same text.
    expect(search([{ ...notes, searchAboutTerms: ["Imports"] }], "exp")).toEqual([]);
  });

  it("finds a worktree after replacing a digit with its full-width form", () => {
    const notes = { ...item("notes", "Release notes", 1), searchAboutTerms: ["v２"] };
    const chats = [notes];
    expect(search(chats, "v2")).toEqual([]);
    expect(search(chats, "v２")).toEqual([notes]);
    expect(search(chats, "v2")).toEqual([]);
  });

  it("keeps the whole word above newer fragments when a computer answers", () => {
    const recent = { ...item("recent", "Compass on phones", 2), activityAt: "2026-11-20" };
    const word = { ...item("word", "Pass comparison", 1), activityAt: "2026-10-20" };
    const exact = { ...item("exact", "Pass", 0), activityAt: "2026-10-01" };
    const remote = {
      ...exact,
      threadContentMatch: {
        query: "pass",
        source: "user" as const,
        snippet: "",
        about: true,
        literal: true,
        matchStrength: 3,
      },
    };
    for (const last of [exact, remote]) {
      expect(search([recent, word, last], "pass").map((row) => row.value)).toEqual([
        "exact",
        "word",
        "recent",
      ]);
    }
  });

  it("puts the whole title first even before the message search answers", () => {
    const recent = { ...item("recent", "Garden planner notes", 2), activityAt: "2026-11-20" };
    const exact = { ...item("exact", "Garden planner", 1), activityAt: "2026-10-20" };
    expect(search([recent, exact], "planner garden")[0]?.value).toBe("exact");
  });

  it("puts a matching chat title above settings found only through hidden aliases", () => {
    const groups = (title: string, section: string, chatTitle: string) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        isInSubmenu: false,
        query: "checkout",
        projectSearchItems: [],
        settingsSearchItems: [
          { ...item("setting:pull", title, 0), searchTerms: [title, section, "checkout"] },
        ],
        threadSearchItems: [item("thread:shop", chatTitle, 1, "checkout")],
      }).map((group) => group.label);
    expect(groups("Automatically pull", "Source control", "Fix checkout")).toEqual([
      "Chats",
      "Settings",
    ]);
    expect(groups("Checkout location", "Storage", "Fix checkout")).toEqual(["Settings", "Chats"]);
    expect(groups("Location", "Checkout", "Fix checkout")).toEqual(["Settings", "Chats"]);
    expect(groups("Automatically pull", "Source control", "Fix totals")).toEqual([
      "Settings",
      "Chats",
    ]);
  });

  it("keeps chats above hidden aliases when a message match overtakes the chat title", () => {
    const threads = [
      { ...item("thread:shop", "Fix checkout", 1), threadSearchKey: "shop" },
      { ...item("thread:totals", "Fix totals", 2), threadSearchKey: "totals" },
    ];
    const labels = (threadSearchItems: CommandPaletteActionItem[]) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        isInSubmenu: false,
        query: "checkout",
        projectSearchItems: [],
        settingsSearchItems: [
          {
            ...item("setting:pull", "Automatically pull", 0),
            searchTerms: ["Pull", "Source control", "checkout"],
          },
        ],
        threadSearchItems,
      }).map((group) => [group.label, group.items[0]?.value]);
    expect(labels(threads)[0]).toEqual(["Chats", "thread:shop"]);
    const answered = threads.map((thread) =>
      thread.threadSearchKey === "shop"
        ? thread
        : {
            ...thread,
            threadContentMatch: {
              environmentId: EnvironmentId.make("local"),
              threadId: ThreadId.make("totals"),
              query: "checkout",
              snippet: "checkout, checkout and checkout",
              about: true,
              literal: true,
              matchStrength: 9,
            } as unknown as NonNullable<CommandPaletteActionItem["threadContentMatch"]>,
          },
    );
    expect(labels(answered)[0]).toEqual(["Chats", "thread:totals"]);
  });

  it("ranks literal titles, fuzzy titles and partial project context in that order", () => {
    const items = [
      item("context", "Fix spacing", 100, "kbnav project"),
      item("fuzzy-old", "Keyboard navigation", 1),
      item("fuzzy-new", "Improve keyboard navigation", 2),
      item("literal", "kbnav", 0),
    ];
    expect(search(items, "kbnav").map((entry) => entry.value)).toEqual([
      "literal",
      "fuzzy-new",
      "fuzzy-old",
      "context",
    ]);
  });

  it("keeps an older exact thread ID reachable when the results hit the cap", () => {
    const threads = [
      ...Array.from({ length: 150 }, (_, index) =>
        makeThread({
          id: ThreadId.make(`fuzzy-${index}`),
          title: `A Better Cancellation Dashboard ${index}`,
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
      ),
      makeThread({ id: ThreadId.make("abcd"), title: "Fix keyboard focus" }),
    ];
    const items = buildThreadActionItems({
      threads,
      // This partial match precedes the exact ID in the item's search fields.
      projectTitleById: new Map([[PROJECT_ID, "abcd workspace"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async () => {},
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "abcd",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups[0]?.label).toBe("Chats · 100 of 151 matches");
    expect(groups[0]?.items).toHaveLength(100);
    expect(groups[0]?.items.at(-1)?.value).toBe("thread:abcd");
  });

  it("ranks an exact normalized project field above a fuzzy title", () => {
    expect(
      search(
        [
          item("fuzzy", "A Better Cancellation Dashboard", 100),
          item("project", "Fix keyboard focus", 0, "ÀBCD"),
        ],
        "abcd",
      ).map((entry) => entry.value),
    ).toEqual(["project", "fuzzy"]);
  });

  it("keeps accent-insensitive matching and restricts fuzzy search to titles", () => {
    expect(search([item("accent", "Réwork keyboard navigation", 1)], "rwkbnav")).toHaveLength(1);
    expect(
      search([item("context", "Fix spacing", 1, "Keyboard navigation")], "kbnav"),
    ).toHaveLength(0);
    expect(search([item("empty", "", 1, "Keyboard navigation")], "kbnav")).toHaveLength(0);
  });

  it("searches the current immutable item after its title changes", () => {
    const original = item("chat", "Keyboard navigation", 1);
    expect(search([original], "kbnav")).toHaveLength(1);
    const renamed = { ...original, title: "Fix spacing", searchTerms: ["Fix spacing"] };
    expect(search([renamed], "kbnav")).toHaveLength(0);
  });
});

describe("content matches without rebuilding the title index", () => {
  it("only replaces matched items and scopes duplicate chat IDs by environment", () => {
    const base = {
      kind: "action" as const,
      title: "Chat",
      searchTerms: ["Chat", "same-id"],
      icon: null,
      run: async () => {},
    };
    const items = [
      { ...base, value: "a", threadSearchKey: '["a","same-id"]' },
      { ...base, value: "b", threadSearchKey: '["b","same-id"]' },
    ];
    expect(withThreadContentSearchMatches(items, new Map())).toBe(items);
    const matched = withThreadContentSearchMatches(
      items,
      new Map([
        [
          '["b","same-id"]',
          { source: "assistant", snippet: "Keyboard navigation", query: "keyboard" },
        ],
      ]),
    );
    expect(matched[0]).toBe(items[0]);
    expect(matched[1]).not.toBe(items[1]);
    expect(matched[1]?.threadContentMatch?.source).toBe("assistant");
    const results = filterCommandPaletteGroups({
      activeGroups: [],
      query: "keyboard",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: matched,
    });
    expect(results[0]?.items.map((entry) => entry.value)).toEqual(["b"]);
  });
});

it("keeps semantic matches whose snippets do not contain the query", () => {
  const item = {
    kind: "action" as const,
    value: "semantic",
    title: "Keychain",
    searchTerms: ["keychain"],
    icon: null,
    run: async () => {},
    threadContentMatch: {
      source: "user" as const,
      snippet: "Store credentials in the system keychain",
      query: "secure password storage",
    },
  };
  const groups = filterCommandPaletteGroups({
    activeGroups: [],
    query: "secure password storage",
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: [item],
  });
  expect(groups[0]?.items.map((item) => item.value)).toEqual(["semantic"]);
  expect(
    filterCommandPaletteGroups({
      activeGroups: [],
      query: "unrelated garden",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [item],
    }),
  ).toEqual([]);
});

it("ranks archived message hits above workspace and meaning matches in chat results", () => {
  const base = { kind: "action" as const, searchTerms: [], icon: null, run: async () => {} };
  const query = "blur";
  const groups = filterCommandPaletteGroups({
    activeGroups: [],
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: [
      { ...base, value: "workspace", title: "Recent work", searchAboutTerms: ["blur"] },
      {
        ...base,
        value: "meaning",
        title: "Image effects",
        threadContentMatch: {
          source: "assistant",
          snippet: "Mask details",
          query,
          matchStrength: 0,
          closeness: 36,
        },
      },
      {
        ...base,
        value: "closest",
        title: "Hiding faces",
        threadContentMatch: {
          source: "assistant",
          snippet: "Soften that part",
          query,
          matchStrength: 0,
          closeness: 40,
        },
      },
      { ...base, value: "id", title: "By its ID", searchTerms: ["By its ID", "chat-blur-1"] },
      {
        ...base,
        value: "message",
        title: "Build Prompt Based Image Cropping App",
        threadContentMatch: {
          source: "assistant",
          snippet: "Published at blur.example.dev",
          query,
          archived: true,
          literal: true,
          matchStrength: 1,
        },
      },
    ],
  });
  expect(groups[0]?.items.map((item) => item.value)).toEqual([
    "message",
    "workspace",
    "id",
    "closest",
    "meaning",
  ]);
});

describe("linked pull request thread navigation", () => {
  it("keeps archived relations searchable and routes them through the PR environment", async () => {
    const environmentId = EnvironmentId.make("remote");
    const id = ThreadId.make("archived-thread");
    const runThread = vi.fn(async () => {});
    const query = "https://github.com/acme/web/pull/42";
    const linkedThreads = {
      environmentId,
      threads: [
        {
          id,
          projectId: ProjectId.make("project"),
          title: "Completed work",
          archivedAt: "2026-09-01T00:00:00.000Z",
        },
      ],
    };
    const state = reduceCommandPaletteUiState(
      { open: false, mode: "command", openIntent: null },
      {
        _tag: "OpenSearch",
        query,
        linkedThreads,
      },
    );
    expect(state.openIntent).toEqual({ kind: "search", query, linkedThreads });
    const items = buildLinkedThreadActionItems({ ...linkedThreads, query, icon: null, runThread });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items)).toEqual(items);
    expect(items[0]?.description).toBe("Archived chat");
    await items[0]?.run();
    expect(runThread).toHaveBeenCalledWith({ environmentId, id });
  });
});

describe("buildCommandPaletteProjectMetadata", () => {
  const localEnvironmentId = EnvironmentId.make("environment-local");
  const remoteEnvironmentId = EnvironmentId.make("environment-build-box");
  const locations = new Map([
    [localEnvironmentId, { kind: "local" as const, label: "Local", machine: "laptop" as const }],
    [
      remoteEnvironmentId,
      { kind: "remote" as const, label: "Build box", machine: "server" as const },
    ],
  ]);

  it("makes every member environment and path searchable", () => {
    const metadata = buildCommandPaletteProjectMetadata({
      projects: [
        {
          environmentId: localEnvironmentId,
          title: "SSHCode",
          workspaceRoot: "/Users/theo/Projects/t3code",
        },
        {
          environmentId: remoteEnvironmentId,
          title: "t3code",
          workspaceRoot: "/srv/t3code",
        },
      ],
      locationByEnvironmentId: locations,
    });

    expect(metadata.searchTerms).toEqual([
      "SSHCode",
      "/Users/theo/Projects/t3code",
      "Local",
      "t3code",
      "/srv/t3code",
      "Build box",
    ]);
    expect(metadata.environmentLabels).toEqual(["Local", "Build box"]);

    const [filteredGroup] = filterCommandPaletteGroups({
      activeGroups: [],
      query: "build box",
      isInSubmenu: false,
      projectSearchItems: [
        {
          kind: "action",
          value: "project:t3code",
          title: "SSHCode",
          searchTerms: metadata.searchTerms,
          icon: null,
          run: async () => undefined,
        },
      ],
      threadSearchItems: [],
    });
    expect(filteredGroup?.items).toHaveLength(1);
  });

  it("deduplicates grouped checkouts by environment", () => {
    const metadata = buildCommandPaletteProjectMetadata({
      projects: [
        {
          environmentId: remoteEnvironmentId,
          title: "SSHCode",
          workspaceRoot: "/srv/t3code",
        },
        {
          environmentId: remoteEnvironmentId,
          title: "SSHCode worktree",
          workspaceRoot: "/srv/t3code-feature",
        },
      ],
      locationByEnvironmentId: locations,
    });

    expect(metadata.environmentLabels).toEqual(["Build box"]);
  });

  it("deduplicates distinct environments with the same label", () => {
    const secondRemoteEnvironmentId = EnvironmentId.make("environment-build-box-2");
    const metadata = buildCommandPaletteProjectMetadata({
      projects: [
        {
          environmentId: remoteEnvironmentId,
          title: "SSHCode",
          workspaceRoot: "/srv/t3code",
        },
        {
          environmentId: secondRemoteEnvironmentId,
          title: "SSHCode mirror",
          workspaceRoot: "/srv/mirror/t3code",
        },
      ],
      locationByEnvironmentId: new Map([
        [remoteEnvironmentId, { label: "Build box" }],
        [secondRemoteEnvironmentId, { label: "Build box" }],
      ]),
    });

    expect(metadata.environmentLabels).toEqual(["Build box"]);
  });

  it("uses a human-readable fallback when presentation data is unavailable", () => {
    const metadata = buildCommandPaletteProjectMetadata({
      projects: [
        {
          environmentId: remoteEnvironmentId,
          title: "SSHCode",
          workspaceRoot: "/srv/t3code",
        },
      ],
      locationByEnvironmentId: new Map(),
    });

    expect(metadata.searchTerms).toContain("Remote");
    expect(metadata.environmentLabels).toEqual(["Remote"]);
  });
});

describe("reduceCommandPaletteUiState", () => {
  const closedState = { open: false, mode: "command", openIntent: null } as const;

  it("toggles each overlay mode open and closed", () => {
    const filesOpen = reduceCommandPaletteUiState(closedState, {
      _tag: "ToggleMode",
      mode: "files",
    });
    expect(filesOpen).toEqual({ open: true, mode: "files", openIntent: null });

    const contentOpen = reduceCommandPaletteUiState(filesOpen, {
      _tag: "ToggleMode",
      mode: "content",
    });
    expect(contentOpen).toEqual({ open: true, mode: "content", openIntent: null });

    expect(
      reduceCommandPaletteUiState(contentOpen, { _tag: "ToggleMode", mode: "content" }),
    ).toEqual({ open: false, mode: "content", openIntent: null });
  });

  it("switches between open modes without closing", () => {
    const filesOpen = reduceCommandPaletteUiState(closedState, {
      _tag: "ToggleMode",
      mode: "files",
    });
    expect(reduceCommandPaletteUiState(filesOpen, { _tag: "ToggleMode", mode: "command" })).toEqual(
      {
        open: true,
        mode: "command",
        openIntent: null,
      },
    );
  });

  it("opens PR search from another overlay and replaces an earlier search", () => {
    const first = reduceCommandPaletteUiState(
      { open: true, mode: "files", openIntent: null },
      {
        _tag: "OpenSearch",
        query: "https://github.com/acme/web/pull/7",
      },
    );
    expect(first).toEqual({
      open: true,
      mode: "command",
      openIntent: { kind: "search", query: "https://github.com/acme/web/pull/7" },
    });
    const second = reduceCommandPaletteUiState(first, {
      _tag: "OpenSearch",
      query: "https://github.com/acme/web/pull/8",
    });
    expect(second.openIntent).toEqual({
      kind: "search",
      query: "https://github.com/acme/web/pull/8",
    });
    expect(
      reduceCommandPaletteUiState(second, { _tag: "SetOpen", open: false }).openIntent,
    ).toBeNull();
  });

  it("routes open intents to command mode", () => {
    const filesOpen = reduceCommandPaletteUiState(closedState, {
      _tag: "ToggleMode",
      mode: "files",
    });
    expect(reduceCommandPaletteUiState(filesOpen, { _tag: "OpenAddProject" })).toEqual({
      open: true,
      mode: "command",
      openIntent: { kind: "add-project" },
    });
    expect(reduceCommandPaletteUiState(filesOpen, { _tag: "OpenNewThreadIn" })).toEqual({
      open: true,
      mode: "command",
      openIntent: { kind: "new-thread-in" },
    });
  });

  it("preserves the mode on close and resets it on open", () => {
    const filesOpen = reduceCommandPaletteUiState(closedState, {
      _tag: "ToggleMode",
      mode: "files",
    });

    expect(reduceCommandPaletteUiState(filesOpen, { _tag: "SetOpen", open: false })).toEqual({
      open: false,
      mode: "files",
      openIntent: null,
    });
    expect(reduceCommandPaletteUiState(filesOpen, { _tag: "SetOpen", open: true })).toEqual({
      open: true,
      mode: "command",
      openIntent: null,
    });
  });
});

describe("enumerateCommandPaletteItems", () => {
  it("assigns positional jump shortcuts to the first nine displayed items", () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      kind: "action" as const,
      value: `project-${index + 1}`,
      searchTerms: [],
      title: `Project ${index + 1}`,
      icon: null,
      shortcutCommand: "chat.new" as const,
      run: async () => undefined,
    }));

    expect(enumerateCommandPaletteItems(items).map((item) => item.shortcutCommand)).toEqual([
      "thread.jump.1",
      "thread.jump.2",
      "thread.jump.3",
      "thread.jump.4",
      "thread.jump.5",
      "thread.jump.6",
      "thread.jump.7",
      "thread.jump.8",
      "thread.jump.9",
      undefined,
    ]);
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    environmentId: LOCAL_ENVIRONMENT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("threadsForSecondPane", () => {
  it("offers the chats used last first and subagents' chats after them", () => {
    const lead = ThreadId.make("lead");
    const chat = (id: string, day: number, overrides: Partial<Thread> = {}) =>
      makeThread({
        id: ThreadId.make(id),
        updatedAt: `2026-03-0${day}T00:00:00.000Z`,
        ...overrides,
      });
    const subagent = {
      lineage: { rootThreadId: lead, parentThreadId: lead, relationshipToParent: "subagent" },
    } as const;
    expect(
      threadsForSecondPane([
        chat("sub-old", 3, subagent),
        chat("lead", 2),
        chat("sub-new", 8, subagent),
        chat("archived", 9, { archivedAt: "2026-03-09T00:00:00.000Z" }),
        chat("newest", 7),
      ]).map((thread) => thread.id),
    ).toEqual(["newest", "lead", "sub-new", "sub-old"]);
  });
});

describe("buildProjectActionItems", () => {
  it("shows the grouped display name but keeps the real title for icons", () => {
    const project = makeProject({ title: "fleet", workspaceRoot: "/Users/theo/Code/p/fleet" });
    const iconTitles: string[] = [];
    const [item] = buildProjectActionItems({
      projects: [{ ...project, displayName: "t3dotgg/fleet" }],
      valuePrefix: "project",
      icon: (candidate) => {
        iconTitles.push(candidate.title);
        return null;
      },
      runProject: async () => undefined,
    });

    expect(item?.title).toBe("t3dotgg/fleet");
    expect(item?.searchTerms).toEqual(
      expect.arrayContaining(["t3dotgg/fleet", "fleet", "/Users/theo/Code/p/fleet"]),
    );
    expect(iconTitles).toEqual(["fleet"]);
  });
});

describe("buildThreadActionItems", () => {
  it("orders threads by activity and supplies the timestamp shown in each result", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-older"),
          title: "Older thread",
          updatedAt: "2026-03-24T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-newer"),
          title: "Newer thread",
          createdAt: "2026-03-20T00:00:00.000Z",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:thread-older", "thread:thread-newer"]);
    expect(items[0]?.activityAt).toBe("2026-03-24T12:00:00.000Z");
    expect(items[1]?.activityAt).toBe("2026-03-20T00:00:00.000Z");
  });

  it("ranks literal title matches ahead of newer project matches", () => {
    const threadItems = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-context-match"),
          title: "Fix navbar spacing",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-title-match"),
          title: "Project kickoff notes",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: threadItems,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("threads-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:thread-title-match",
      "thread:thread-context-match",
    ]);
  });

  it("orders topic matches by activity ahead of newer passing mentions", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("old-prefix"),
        title: "Convex InvalidCursor in Convex threads query",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("recent-title"),
        title: "Review the schema migration",
        worktreePath: "/work/convex/schema-migration",
        createdAt: "2025-12-01T00:00:00.000Z",
        updatedAt: "2026-03-24T00:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("recent-content"),
        title: "Fix schema validation",
        createdAt: "2026-03-25T00:00:00.000Z",
        updatedAt: "2026-03-25T00:00:00.000Z",
      }),
    ];
    const items = buildThreadActionItems({
      threads,
      projectTitleById: new Map([[PROJECT_ID, "SSHCode"]]),
      sortOrder: "created_at",
      icon: null,
      getContentMatch: (thread) =>
        thread.id === ThreadId.make("recent-title")
          ? {
              about: true,
              literal: true,
              source: "user",
              snippet: "Review https://example.test/convex",
              query: "convex",
            }
          : thread.id === ThreadId.make("recent-content")
            ? { literal: true, source: "user", snippet: "Please check Convex", query: "convex" }
            : undefined,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "convex",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:recent-title",
      "thread:old-prefix",
      "thread:recent-content",
    ]);
  });

  it("puts a live chat above the archived chat it moved from", () => {
    const live = makeThread({
      id: ThreadId.make("live"),
      title: "Moss report",
      updatedAt: "2026-03-20T00:00:00.000Z",
    });
    const between = makeThread({
      id: ThreadId.make("between"),
      title: "Moss report notes",
      updatedAt: "2026-03-21T00:00:00.000Z",
    });
    const originalRef = { environmentId: live.environmentId, threadId: ThreadId.make("original") };
    const search = (
      movedFrom: typeof originalRef | undefined,
      movedTo: typeof originalRef | undefined,
    ) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        query: "moss report",
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [
          ...buildThreadActionItems({
            threads: [
              {
                ...live,
                ...(movedFrom ? { source: { movedFrom: { ...movedFrom, label: "Tower" } } } : {}),
              },
              between,
            ],
            projectTitleById: new Map(),
            sortOrder: "updated_at",
            icon: null,
            runThread: async () => undefined,
          }),
          {
            kind: "action",
            value: "search:original",
            threadSearchKey: threadSearchMatchKey(originalRef),
            title: "Moss report",
            icon: null,
            searchTerms: ["Moss report", ""],
            threadContentMatch: {
              source: "user",
              snippet: "",
              query: "moss report",
              literal: true,
              about: true,
              matchStrength: 9,
              archived: true,
              ...(movedTo ? { movedTo } : {}),
            },
            run: async () => undefined,
          },
        ],
      })[0]?.items.map((item) => item.value);

    const liveFirst = ["thread:live", "search:original", "thread:between"];
    expect(search(originalRef, undefined)).toEqual(liveFirst);
    expect(search(undefined, { environmentId: live.environmentId, threadId: live.id })).toEqual(
      liveFirst,
    );
    expect(search(undefined, undefined)).toEqual([
      "search:original",
      "thread:between",
      "thread:live",
    ]);
  });

  it("puts a live chat above a loaded original that says where it went", () => {
    const live = makeThread({
      id: ThreadId.make("live"),
      title: "Moss report",
      updatedAt: "2026-03-20T00:00:00.000Z",
    });
    const original = {
      ...makeThread({
        id: ThreadId.make("original"),
        title: "Moss report",
        updatedAt: "2026-03-21T00:00:00.000Z",
      }),
      source: {
        movedTo: {
          environmentId: live.environmentId,
          threadId: live.id,
          movedAt: "2026-03-21T00:00:00.000Z",
        },
      },
    };
    const [group] = filterCommandPaletteGroups({
      activeGroups: [],
      query: "moss report",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: buildThreadActionItems({
        threads: [original, { ...live, source: {} }],
        projectTitleById: new Map(),
        sortOrder: "updated_at",
        icon: null,
        runThread: async () => undefined,
      }),
    });
    expect(group?.items.map((item) => item.value)).toEqual(["thread:live", "thread:original"]);
  });

  it("preserves thread project-name matches when there is no stronger title match", () => {
    const group: CommandPaletteGroup = {
      value: "threads-search",
      label: "Threads",
      items: [
        {
          kind: "action",
          value: "thread:project-context-only",
          searchTerms: ["Fix navbar spacing", "Project"],
          title: "Fix navbar spacing",
          description: "Project",
          icon: null,
          run: async () => undefined,
        },
      ],
    };

    const groups = filterCommandPaletteGroups({
      activeGroups: [group],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((item) => item.value)).toEqual(["thread:project-context-only"]);
  });

  it("ranks an order-independent setting title match above a split context match", () => {
    const settingsSearchItems = [
      {
        kind: "action" as const,
        value: "setting:context-match",
        searchTerms: ["Pairing settings", "remote backend"],
        title: "Context match",
        icon: null,
        run: async () => undefined,
      },
      {
        kind: "action" as const,
        value: "setting:remote-pairing",
        searchTerms: ["Remote pairing", "connections"],
        title: "Remote pairing",
        icon: null,
        run: async () => undefined,
      },
    ];

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "pairing remote",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems,
      threadSearchItems: [],
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("settings-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "setting:remote-pairing",
      "setting:context-match",
    ]);
  });

  it("keeps accent-insensitive setting results", () => {
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "thè\u{1ab0}mes",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [
        {
          kind: "action",
          value: "setting:theme",
          searchTerms: ["Themes", "Appearance"],
          title: "Themes",
          icon: null,
          run: async () => undefined,
        },
      ],
      threadSearchItems: [],
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual(["setting:theme"]);
  });

  it("normalizes case independently of the host locale", () => {
    const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
    const localeLowerCase = vi
      .spyOn(String.prototype, "toLocaleLowerCase")
      .mockImplementation(function (this: string) {
        return toLocaleLowerCase.call(this, "tr");
      });
    try {
      const groups = filterCommandPaletteGroups({
        activeGroups: [],
        query: "GIT",
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [],
        settingsSearchItems: [
          {
            kind: "action",
            value: "setting:version-control",
            title: "Version control",
            searchTerms: ["git"],
            icon: null,
            run: async () => undefined,
          },
        ],
      });
      expect(groups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
        "setting:version-control",
      ]);
    } finally {
      localeLowerCase.mockRestore();
    }
  });

  it("keeps message excerpts searchable without replacing thread metadata", () => {
    const [item] = buildThreadActionItems({
      threads: [makeThread({ branch: "feat/search" })],
      projectTitleById: new Map([[PROJECT_ID, "SSHCode"]]),
      sortOrder: "updated_at",
      icon: null,
      getContentMatch: () => ({
        source: "assistant",
        snippet: "The relay reconnect is now bounded.",
        query: "reconnect",
      }),
      runThread: async (_thread) => undefined,
    });

    expect(item?.searchTerms).toContain("The relay reconnect is now bounded.");
    expect(item?.threadContentMatch).toEqual({
      source: "assistant",
      snippet: "The relay reconnect is now bounded.",
      query: "reconnect",
    });
    expect(item?.description).toBe("SSHCode · #feat/search");
  });

  it("surfaces threads when the query is their ID, without outranking title matches", () => {
    const idThread = makeThread({
      id: ThreadId.make("thread-alpha-1234"),
      title: "Unrelated work",
      updatedAt: "2026-03-05T00:00:00.000Z",
    });
    const titleThread = makeThread({
      id: ThreadId.make("thread-other-9999"),
      title: "Fix thread-alpha-1234 flakes",
      updatedAt: "2026-03-04T00:00:00.000Z",
    });
    const items = buildThreadActionItems({
      threads: [idThread, titleThread],
      projectTitleById: new Map([[PROJECT_ID, "SSHCode"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "  THREAD-ALPHA-1234  ",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups.flatMap((group) => group.items)).toEqual([
      expect.objectContaining({ value: `thread:${titleThread.id}` }),
      expect.objectContaining({ value: `thread:${idThread.id}` }),
    ]);
  });

  it("prefers renderDescription when provided", () => {
    const [item] = buildThreadActionItems({
      threads: [makeThread({ branch: "feat/search", worktreePath: "/tmp/wt" })],
      projectTitleById: new Map([[PROJECT_ID, "SSHCode"]]),
      sortOrder: "updated_at",
      icon: null,
      renderDescription: (thread, { projectTitle }) =>
        `${projectTitle}:${thread.branch}:${thread.worktreePath ? "wt" : "local"}`,
      runThread: async (_thread) => undefined,
    });

    expect(item?.description).toBe("SSHCode:feat/search:wt");
  });

  it("filters archived threads out of thread search items", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          title: "Active thread",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-archived"),
          title: "Archived thread",
          archivedAt: "2026-03-20T00:00:00.000Z",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:thread-active"]);
  });
});

describe("buildBrowseGroups", () => {
  it("waits for asynchronous browse navigation actions", async () => {
    let finishNavigation: (() => void) | undefined;
    const browseTo = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishNavigation = resolve;
        }),
    );
    const groups = buildBrowseGroups({
      browseEntries: [{ name: "Downloads", fullPath: "/Users/test/Downloads" }],
      browseQuery: "~/",
      canBrowseUp: false,
      upIcon: null,
      directoryIcon: null,
      browseUp: vi.fn(),
      browseTo,
    });
    const item = groups[0]?.items[0];
    if (!item || item.kind !== "action") {
      throw new Error("Expected a browse action");
    }

    let actionSettled = false;
    const action = item.run().then(() => {
      actionSettled = true;
    });
    await Promise.resolve();

    expect(browseTo).toHaveBeenCalledWith("Downloads");
    expect(actionSettled).toBe(false);

    finishNavigation?.();
    await action;
    expect(actionSettled).toBe(true);
  });
});

describe("filterPinnedBrowseEntries", () => {
  const entries = [
    { name: "repo", fullPath: "/projects/repo" },
    { name: "work", fullPath: "/projects/work" },
  ];

  it("shows sibling folders without losing an existing pinned destination", () => {
    expect(
      filterPinnedBrowseEntries({
        browseEntries: entries,
        filterQuery: "repo",
        pinnedDirectoryName: "repo",
        caseSensitive: true,
      }),
    ).toEqual({ visibleEntries: entries, exactEntry: entries[0] });
  });

  it("matches a folder whose accents a Mac stored apart from their letters", () => {
    const stored = { name: "U\u0308bung", fullPath: "/work/U\u0308bung" };
    expect(
      filterPinnedBrowseEntries({
        browseEntries: [stored],
        filterQuery: "\u00dcbung",
        pinnedDirectoryName: "repo",
        caseSensitive: true,
      }),
    ).toEqual({ visibleEntries: [stored], exactEntry: stored });
  });

  it("matches an existing pinned destination without Windows casing", () => {
    const windowsEntries = [
      { name: "Repo", fullPath: "C:\\projects\\Repo" },
      { name: "work", fullPath: "C:\\projects\\work" },
    ];
    expect(
      filterPinnedBrowseEntries({
        browseEntries: windowsEntries,
        filterQuery: "repo",
        pinnedDirectoryName: "repo",
        caseSensitive: false,
      }),
    ).toEqual({
      visibleEntries: windowsEntries,
      exactEntry: windowsEntries[0],
    });
  });
});

it.each([
  "#10839",
  "10839",
  "pingdotgg/t3code#10839",
  "https://github.com/pingdotgg/t3code/pull/10839",
])("finds linked threads from PR query %s", (query) => {
  const items = buildThreadActionItems({
    threads: [
      makeThread({
        title: "Implementation",
        pullRequests: [
          {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 10839,
            url: "https://github.com/pingdotgg/t3code/pull/10839",
            source: "manual",
            linkedAt: "2026-09-08T00:00:00Z",
            snapshot: null,
            stack: null,
          },
        ],
      }),
      makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
    ],
    projectTitleById: new Map(),
    sortOrder: "updated_at",
    icon: null,
    runThread: async () => undefined,
  });
  const groups = filterCommandPaletteGroups({
    activeGroups: [],
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: items,
  });
  expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
    "Implementation",
  ]);
});

describe("filterCommandPaletteGroups", () => {
  it.each([
    ["open settings", "action:settings"],
    ["Open Settings", "action:settings"],
    ["new chat on tower", "action:tower"],
    ["preferences", "action:settings"],
  ])("finds an action by the words on its row: %s", (query, found) => {
    const action = (value: string, title: string, searchTerms: string[]) =>
      ({
        kind: "action",
        value,
        title,
        searchTerms,
        icon: null,
        run: async () => undefined,
      }) satisfies CommandPaletteActionItem;
    const [group] = filterCommandPaletteGroups({
      activeGroups: buildRootGroups({
        actionItems: [
          action("action:settings", "Open settings", ["settings", "preferences"]),
          action("action:tower", "New chat on Tower", ["new chat", "Tower", "machine"]),
        ],
        recentThreadItems: [],
      }),
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(group?.items.map((entry) => entry.value)).toEqual([found]);
  });

  it("puts the action whose row has the typed words above one that has them here and there", () => {
    const action = (value: string, title: string, searchTerms: string[]) =>
      ({
        kind: "action",
        value,
        title,
        searchTerms,
        icon: null,
        run: async () => undefined,
      }) satisfies CommandPaletteActionItem;
    const [group] = filterCommandPaletteGroups({
      activeGroups: buildRootGroups({
        actionItems: [
          action("action:notes", "Open notes", ["notes", "settings", "project"]),
          action(
            "action:project-settings",
            "Project settings",
            "project settings name icon scripts model workspace grouping checkout remove".split(
              " ",
            ),
          ),
        ],
        recentThreadItems: [],
      }),
      query: "project setting",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(group?.items.map((entry) => entry.value)).toEqual([
      "action:project-settings",
      "action:notes",
    ]);
  });

  it("sorts secondary settings results after other matches", () => {
    const item = (value: string, title: string, secondary?: boolean) =>
      ({
        kind: "action",
        value,
        title,
        searchTerms: [title, "General"],
        icon: null,
        run: async () => undefined,
        ...(secondary ? { secondary } : {}),
      }) satisfies CommandPaletteActionItem;
    const [group] = filterCommandPaletteGroups({
      activeGroups: [],
      query: "model",
      isInSubmenu: false,
      projectSearchItems: [],
      settingsSearchItems: [
        item("setting:keybinding-modelPicker.toggle", "Model Picker: Toggle", true),
        item("setting:default-model", "Default model"),
      ],
      threadSearchItems: [],
    });
    expect(group?.items.map((entry) => entry.value)).toEqual([
      "setting:default-model",
      "setting:keybinding-modelPicker.toggle",
    ]);
  });
});

describe("virtualized command palette rows", () => {
  const action = (value: string, disabled = false): CommandPaletteActionItem => ({
    kind: "action",
    value,
    searchTerms: [],
    title: value,
    icon: null,
    ...(disabled ? { disabled } : {}),
    run: async () => {},
  });
  const groups: CommandPaletteGroup[] = [
    { value: "actions", label: "Actions", items: [action("new-thread"), action("offline", true)] },
    { value: "threads", label: "Threads", items: [action("thread-a"), action("thread-b")] },
  ];

  it("keeps group order and headings while indexing only enabled items", () => {
    const { rows, itemValues, rowIndexByItemIndex } = buildCommandPaletteRows(groups);

    expect(rows.map((row) => (row.kind === "label" ? `# ${row.label}` : row.key))).toEqual([
      "# Actions",
      "actions:new-thread",
      "actions:offline",
      "# Threads",
      "threads:thread-a",
      "threads:thread-b",
    ]);
    expect(itemValues).toEqual(["new-thread", "thread-a", "thread-b"]);
    expect(rowIndexByItemIndex).toEqual([1, 4, 5]);
    expect(rows.flatMap((row) => (row.kind === "item" ? [row.itemIndex] : []))).toEqual([
      0,
      null,
      1,
      2,
    ]);
  });

  it("resolves Enter to the highlighted item without needing its row mounted", () => {
    expect(findHighlightedCommandPaletteItem(groups, "thread-b")?.value).toBe("thread-b");
    expect(findHighlightedCommandPaletteItem(groups, "offline")).toBeNull();
    expect(findHighlightedCommandPaletteItem(groups, null)).toBeNull();
  });
});
