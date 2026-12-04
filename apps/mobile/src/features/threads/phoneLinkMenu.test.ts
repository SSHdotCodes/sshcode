import { threadLinkActionMenuItems } from "@t3tools/client-runtime/thread-links";
import { CommandId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { androidMenuTitleLimits } from "../../lib/androidControlSizing";
import { phoneLinkMenuEntries } from "./phoneLinkMenu";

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
