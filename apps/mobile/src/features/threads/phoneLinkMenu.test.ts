import { threadLinkActionMenuItems } from "@t3tools/client-runtime/thread-links";
import { CommandId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { androidMenuTitleLimits } from "../../lib/androidControlSizing";
import { linkedPeerTitles, phoneLinkMenuEntries } from "./phoneLinkMenu";

type MenuThread = Parameters<typeof threadLinkActionMenuItems>[0]["thread"];

const chat = (links: ReadonlyArray<readonly [string, string]> = []): MenuThread => {
  const threadLinks = links.map(([a, b]) => ({
    id: CommandId.make(`${a}-${b}`),
    anchorThreadId: ThreadId.make(a),
    memberIds: [ThreadId.make(a), ThreadId.make(b)],
  }));
  return {
    id: ThreadId.make("a"),
    lineage: { rootThreadId: ThreadId.make("a"), parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    deletedAt: null,
    source: {},
    threadLink: threadLinks[0] ?? null,
    threadLinks,
  } as unknown as MenuThread;
};

const ids = (thread: MenuThread, remoteSupported: boolean): string[] => {
  type Entry = { readonly id: string; readonly children?: ReadonlyArray<Entry> };
  const flat = (items: ReadonlyArray<Entry>): string[] =>
    items.flatMap((item) => [item.id, ...flat(item.children ?? [])]);
  return flat(
    phoneLinkMenuEntries(
      threadLinkActionMenuItems({ thread, supported: true, remoteSupported, permitted: true }),
      remoteSupported,
    ),
  );
};

describe("phoneLinkMenuEntries", () => {
  it("hides starting a link without the threadLinksRemote capability", () => {
    expect(ids(chat(), false)).toEqual([]);
  });

  it("offers starting a link with the capability", () => {
    expect(ids(chat(), true)).toContain("link-chat");
  });

  it("keeps Open and Unlink for a chat that already has a link", () => {
    const linked = ids(chat([["a", "b"]]), false);
    expect(linked).not.toContain("link-chat");
    expect(linked).toEqual(expect.arrayContaining(["open-linked-chat:a-b", "unlink-chat:a-b"]));
  });
});

it("bounds every peer title and action at either Link setting", () => {
  const thread = chat([
    ["a", "b"],
    ["a", "c"],
  ]);
  for (const remoteSupported of [false, true]) {
    const peerItems = ids(thread, remoteSupported).filter(
      (id) => id !== "linked-chats" && id !== "link-chat",
    );
    expect(peerItems).toHaveLength(6);
    for (const id of [...peerItems, "link-settings:remote"]) {
      expect(androidMenuTitleLimits(id)).toEqual({ maxLines: 2, overflow: "ellipsis" });
    }
  }
  expect(androidMenuTitleLimits("link-chat")).toEqual({});
  expect(androidMenuTitleLimits("rename")).toEqual({});
});

describe("linkedPeerTitles", () => {
  const shell = (environmentId: string, id: string, title: string, updatedAt = "t0") => ({
    environmentId,
    id,
    title,
    updatedAt,
  });
  const none: ReadonlyMap<string, string> = new Map();

  it("keeps the same titles while a streamed reply rewrites the chats and follows a rename", () => {
    const shells = [
      shell("env", "a", "Lead"),
      shell("env", "b", "Peer"),
      shell("env", "c", "Other"),
    ];
    const first = linkedPeerTitles(shells, "env", ["b"], none);
    expect([...first]).toEqual([["b", "Peer"]]);

    // Every shell is rewritten on a tick, the peer's title is not.
    const ticked = shells.map((each) => ({ ...each, updatedAt: "t1" }));
    expect(linkedPeerTitles(ticked, "env", ["b"], first)).toBe(first);

    const renamed = linkedPeerTitles(
      ticked.map((each) => (each.id === "b" ? { ...each, title: "Renamed" } : each)),
      "env",
      ["b"],
      first,
    );
    expect([...renamed]).toEqual([["b", "Renamed"]]);
  });

  it("labels only peers listed in the chat's own environment", () => {
    const titles = linkedPeerTitles(
      [shell("other", "b", "Elsewhere"), shell("env", "c", "Unlinked")],
      "env",
      ["b"],
      none,
    );
    expect(titles).toBe(none);
  });
});
