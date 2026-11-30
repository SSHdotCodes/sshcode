import { CommandId, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import {
  canLinkChat,
  linkCandidates,
  linkDirectionNote,
  linkedPeerIds,
  linkModelDisplayName,
  linkShortFolder,
  linkWorkspaceThreadId,
  matchesLinkSearch,
  threadLinkMenuItems,
} from "./threadLinks.ts";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const shell = (
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
  environmentId = mac,
): EnvironmentThreadShell => ({
  ...presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: `Chat ${id}`,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  }),
  ...overrides,
});
const link = (a: string, b: string) => ({
  id: CommandId.make(`${a}-${b}`),
  anchorThreadId: ThreadId.make(a),
  memberIds: [ThreadId.make(a), ThreadId.make(b)],
});

describe("linkedPeerIds", () => {
  it("lists the other member of the chat's link, or nothing", () => {
    expect(linkedPeerIds(shell("a", { threadLink: link("a", "b") }))).toEqual(["b"]);
    expect(linkedPeerIds(shell("b", { threadLink: link("a", "b") }))).toEqual(["a"]);
    expect(linkedPeerIds(shell("a"))).toEqual([]);
    expect(linkedPeerIds(null)).toEqual([]);
  });

  it("lists every peer of a chat with two and with four links, in link order", () => {
    const two = [link("a", "b"), link("c", "a")];
    expect(linkedPeerIds(shell("a", { threadLink: two[0]!, threadLinks: two }))).toEqual([
      "b",
      "c",
    ]);
    const four = [link("a", "b"), link("a", "c"), link("d", "a"), link("a", "e")];
    expect(linkedPeerIds(shell("a", { threadLink: four[0]!, threadLinks: four }))).toEqual([
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  it("reads an old shell that has only the single link field", () => {
    expect(linkedPeerIds(shell("b", { threadLink: link("a", "b") }))).toEqual(["a"]);
  });
});

describe("threadLinkMenuItems", () => {
  const unlinked = shell("a");
  const linked = shell("a", { threadLink: link("a", "b") });

  it("offers Link to an unlinked chat only with the command's grant", () => {
    expect(threadLinkMenuItems({ thread: unlinked, supported: true, permitted: true })).toEqual([
      { id: "link-chat", label: "Link to another chat…", icon: "link-2" },
    ]);
    expect(threadLinkMenuItems({ thread: unlinked, supported: true, permitted: false })).toEqual(
      [],
    );
  });

  it("offers Open linked chat and Unlink on a linked chat; Unlink needs the grant", () => {
    expect(threadLinkMenuItems({ thread: linked, supported: true, permitted: true })).toEqual([
      { id: "open-linked-chat", label: "Open linked chat", icon: "square-arrow-out-up-right" },
      { id: "unlink-chat", label: "Unlink", icon: "unlink-2" },
    ]);
    expect(threadLinkMenuItems({ thread: linked, supported: true, permitted: false })).toEqual([
      { id: "open-linked-chat", label: "Open linked chat", icon: "square-arrow-out-up-right" },
    ]);
  });

  it("offers nothing without the server capability or on chats that cannot link", () => {
    expect(threadLinkMenuItems({ thread: linked, supported: false, permitted: true })).toEqual([]);
    const subagent = shell("s", {
      lineage: {
        rootThreadId: ThreadId.make("a"),
        parentThreadId: ThreadId.make("a"),
        relationshipToParent: "subagent",
      },
    });
    const archived = shell("x", { archivedAt: "2026-11-28T12:00:00.000Z" });
    const comparison = shell("c", {
      source: {
        ...unlinked.source,
        comparison: {
          id: "g",
          title: "Compare",
          threadIds: [ThreadId.make("c"), ThreadId.make("d")],
        },
      },
    });
    for (const thread of [subagent, archived, comparison]) {
      expect(canLinkChat(thread)).toBe(false);
      expect(threadLinkMenuItems({ thread, supported: true, permitted: true })).toEqual([]);
    }
  });
});

describe("linkCandidates", () => {
  it("keeps live unlinked chats on the same server, newest first", () => {
    const source = shell("a");
    const threads = [
      source,
      shell("old", { updatedAt: "2026-11-01T00:00:00.000Z" }),
      shell("new", { updatedAt: "2026-11-20T00:00:00.000Z" }),
      shell("gone", { archivedAt: "2026-11-02T00:00:00.000Z" }),
      shell("elsewhere", {}, tower),
    ];
    expect(linkCandidates(threads, source).map((thread) => thread.id)).toEqual(["new", "old"]);
  });

  it("offers a chat with fewer than 4 links unless it is already linked to the source", () => {
    const withLinks = (id: string, peers: ReadonlyArray<string>) => {
      const links = peers.map((peer) => link(id, peer));
      return shell(id, { threadLink: links[0]!, threadLinks: links });
    };
    const source = withLinks("a", ["paired"]);
    const threads = [
      source,
      withLinks("paired", ["a"]),
      withLinks("one", ["z"]),
      withLinks("three", ["x", "y", "z"]),
      withLinks("full", ["w", "x", "y", "z"]),
    ];
    expect(linkCandidates(threads, source).map((thread) => thread.id)).toEqual(["one", "three"]);
  });
});

describe("Link sheet state", () => {
  const sourceId = ThreadId.make("a");
  const peerId = ThreadId.make("b");

  it("uses the chosen folder, or none for Each keeps its own", () => {
    expect(linkWorkspaceThreadId({ sourceId, peerId, sameFolder: false, choice: "from" })).toBe(
      sourceId,
    );
    expect(linkWorkspaceThreadId({ sourceId, peerId, sameFolder: false, choice: "other" })).toBe(
      peerId,
    );
    expect(
      linkWorkspaceThreadId({ sourceId, peerId, sameFolder: false, choice: "separate" }),
    ).toBeNull();
  });

  it("always shares the folder when both chats already use it", () => {
    expect(linkWorkspaceThreadId({ sourceId, peerId, sameFolder: true, choice: "separate" })).toBe(
      sourceId,
    );
  });

  it("labels folders by their last segment and matches search text loosely", () => {
    expect(linkShortFolder("/Users/me/code/repo/")).toBe("repo");
    expect(linkShortFolder("C:\\work\\app")).toBe("app");
    expect(matchesLinkSearch(["Fix login", "repo", "gpt-5"], "  LOGIN ")).toBe(true);
    expect(matchesLinkSearch(["Fix login", "repo", "gpt-5"], "claude")).toBe(false);
    expect(matchesLinkSearch(["Fix login"], "")).toBe(true);
  });
});

it("explains who can send when the mode ceiling makes a link one-directional", () => {
  const full = { runtimeMode: "full-access", interactionMode: "default" } as const;
  const scoped = { runtimeMode: "approval-required", interactionMode: "plan" } as const;
  expect(linkDirectionNote(full, scoped, "A", "B")).toBe("Only “A” can send to “B”.");
  expect(linkDirectionNote(scoped, full, "A", "B")).toBe("Only “B” can send to “A”.");
  expect(linkDirectionNote(scoped, scoped, "A", "B")).toBeNull();
  expect(
    linkDirectionNote(
      { ...full, interactionMode: "plan" },
      { ...scoped, interactionMode: "default" },
      "A",
      "B",
    ),
  ).toBe("These chats’ modes block sends in both directions.");
});

describe("linkModelDisplayName", () => {
  const providers = [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      models: [{ slug: "qa-balanced", name: "QA Balanced", isDefault: true }],
    },
  ] as unknown as Parameters<typeof linkModelDisplayName>[1];

  it("returns the catalog model display name when known, and formats unknown slugs", () => {
    expect(
      linkModelDisplayName(
        { instanceId: ProviderInstanceId.make("codex"), model: "qa-balanced" },
        providers,
      ),
    ).toBe("QA Balanced");
    expect(
      linkModelDisplayName(
        { instanceId: ProviderInstanceId.make("codex"), model: "claude-sonnet-4-6" },
        providers,
      ),
    ).toBe("Claude Sonnet 4.6");
  });
});
