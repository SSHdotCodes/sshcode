import {
  CommandId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ThreadLinkRemoteShell,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import {
  linkedChatsSummary,
  canLinkChat,
  createPendingRemoteLinkInviteStore,
  PENDING_REMOTE_LINK_INVITE_TTL_MS,
  linkCandidates,
  linkDirectionNote,
  linkedPeerIds,
  linkModelDisplayName,
  linkShortFolder,
  linkWriteWarning,
  linkWorkspaceThreadId,
  matchesLinkSearch,
  parseThreadLinkActionId,
  pendingRemoteLinkMatchCode,
  remoteLinkEndedReasonText,
  remoteLinkErrorText,
  remoteLinkOutcomeText,
  remoteLinkRowLabel,
  remoteHeldNeedsYouText,
  supportsRemoteThreadLinks,
  threadLinkActionMenuItems,
  standingLinkEntries,
  threadLinkEntries,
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

const remoteLink = (id: string, peerName = "Workstation") => ({
  id: CommandId.make(id),
  anchorThreadId: ThreadId.make("a"),
  memberIds: [ThreadId.make("a")],
  remote: {
    role: "host" as const,
    audience: "other" as const,
    peerName,
    peerWorking: false,
    policy: { incoming: "hold" as const, folder: "read" as const, showModel: false },
    state: "active" as const,
  },
});

describe("linkedChatsSummary", () => {
  it("names the peer for one link and only counts two or more", () => {
    expect(linkedChatsSummary("API work", 1)).toBe("Linked with “API work”");
    // A long first title used to hide "and 1 more" in the header.
    expect(linkedChatsSummary("A very long linked chat title", 2)).toBe("2 linked chats");
    expect(linkedChatsSummary(null, 3)).toBe("3 linked chats");
    expect(linkedChatsSummary(null, 1)).toBeNull();
    expect(linkedChatsSummary("API work", 0)).toBeNull();
  });
});

describe("remote thread link helpers", () => {
  it("keeps a remote peer out of linkedPeerIds while exposing it as a remote entry", () => {
    const remote = remoteLink("remote-1");
    const thread = shell("a", { threadLink: remote, threadLinks: [remote] });
    // Attack covered: a remote link has no local peer id; treating memberIds as a peer would open
    // this chat as though it were the other computer.
    expect(linkedPeerIds(thread)).toEqual([]);
    expect(threadLinkEntries(thread)).toMatchObject([
      { kind: "remote", link: { id: "remote-1" }, remote: { peerName: "Workstation" } },
    ]);
  });

  it("requires both the link capability and the remote-link capability", () => {
    // Bug covered: a pre-remote server must render exactly the old UI even when it can do local links.
    expect(supportsRemoteThreadLinks({ threadLinks: true })).toBe(false);
    expect(supportsRemoteThreadLinks({ threadLinksRemote: true })).toBe(false);
    expect(supportsRemoteThreadLinks({ threadLinks: true, threadLinksRemote: true })).toBe(true);
  });

  it.each([
    ["declined", "The other side declined"],
    ["peer-unlinked", "The other side ended this link"],
    ["encryption", "Ended: this computer requires end-to-end encryption"],
    ["peer-encryption", "Ended: the other computer requires end-to-end encryption"],
    ["silent", "Ended after 30 days without contact"],
    ["expired", "The invite expired"],
  ] as const)("uses the ended-copy for %s", (reason, text) => {
    expect(remoteLinkEndedReasonText(reason)).toBe(text);
  });

  it.each([
    [
      "no-guest-address",
      "To create invites here, sign in to T3 Connect in Settings › Connections. Or paste their invite.",
    ],
    [
      "encryption-required",
      "Turn off “Only allow encrypted connections from away” on this computer to link with another one.",
    ],
    ["invite-invalid", "This is not a valid SSHCode link invite, or it has expired."],
    ["peer-too-old", "The other SSHCode is too old for linking."],
    ["link-limit", "This chat already has four links."],
  ] as const)("uses the error copy for %s", (reason, text) => {
    expect(remoteLinkErrorText({ reason, message: "server words" })).toBe(text);
  });
  it("uses the server's message for any other failure", () => {
    expect(remoteLinkErrorText({ message: "Approval is stale." })).toBe("Approval is stale.");
  });

  it("labels a pasted remote link as waiting until approval, then linked as before", () => {
    const base = remoteLink("remote-pending", "");
    const pending = {
      ...base,
      remote: { ...base.remote, role: "dialer" as const, state: "pending" as const },
    };
    expect(remoteLinkRowLabel(pending.remote)).toBe("Waiting for approval on the other computer");
    const active = {
      ...base,
      remote: {
        ...base.remote,
        role: "dialer" as const,
        state: "active" as const,
        peerName: "Workstation",
      },
    };
    expect(remoteLinkRowLabel(active.remote)).toBe("Linked with “Workstation” · another computer");
    // Only the pasting side waits on the other computer; the inviting side has the approval card.
    const hostPending = {
      ...base,
      remote: { ...base.remote, state: "pending" as const, peerName: "Requester" },
    };
    // Nobody is linked before the owner approves, whatever name the caller falls back to.
    expect(remoteLinkRowLabel(hostPending.remote)).toBe("“Requester” wants to link");
    expect(remoteLinkRowLabel(hostPending.remote, "Linked with “Requester”")).toBe(
      "“Requester” wants to link",
    );
    // The other computer sends its chat's title as it is stored, before it has one too.
    expect(remoteLinkRowLabel({ ...hostPending.remote, peerName: "New thread" })).toBe(
      "“New chat” wants to link",
    );
    expect(remoteLinkRowLabel({ ...active.remote, state: "invited", peerName: "" })).toBe(
      "Link invite not used yet",
    );
    expect(remoteLinkRowLabel({ ...active.remote, state: "ended" }, "Linked with “Mac”")).toBe(
      "Link with “Workstation” ended",
    );
  });

  it("counts no ended link beside one that still stands", () => {
    const ended = remoteLink("ended", "Old");
    const over = { ...ended, remote: { ...ended.remote, state: "ended" as const } };
    const shown = (...links: Array<typeof over | ReturnType<typeof remoteLink>>) =>
      standingLinkEntries(threadLinkEntries(shell("own", { threadLinks: links }))).map(
        (entry) => entry.link.id,
      );
    expect(shown(over, remoteLink("live", "New"))).toEqual(["live"]);
    expect(shown(over)).toEqual(["ended"]);
    expect(shown()).toEqual([]);
  });

  it("says what became of a link that was just made or pasted", () => {
    const link = remoteLink("new-link", "");
    const outcome = (change: Partial<ThreadLinkRemoteShell>, hidden = false) =>
      remoteLinkOutcomeText(
        shell("own", { threadLinks: [{ ...link, remote: { ...link.remote, ...change } }] }),
        "new-link",
        hidden,
      );
    expect(remoteLinkOutcomeText(shell("own"), "new-link")).toBeNull();
    expect(outcome({ role: "host", state: "invited" })).toBeNull();
    expect(outcome({ role: "dialer", state: "pending" })).toBeNull();
    expect(outcome({ role: "host", state: "pending" })).toContain("Approve the request");
    expect(outcome({ state: "active", peerName: "Studio" })).toBe("Linked with “Studio”");
    expect(outcome({ state: "active", peerName: "Marble plan" }, true)).toMatch(
      /^Linked with “Chat \w+”$/,
    );
    expect(outcome({ state: "active", peerName: "" }, true)).toBe(
      "Linked with “The other computer”",
    );
    expect(outcome({ state: "ended", endedReason: "declined" })).toBe("The other side declined");
  });

  it("pluralizes the held-message Needs You row", () => {
    expect(remoteHeldNeedsYouText(1, "Workstation")).toBe("1 message from “Workstation” to review");
    expect(remoteHeldNeedsYouText(2, "Workstation")).toBe(
      "2 messages from “Workstation” to review",
    );
  });
});

describe("threadLinkActionMenuItems", () => {
  const local = link("a", "b");
  const remote = remoteLink("remote-1");
  const thread = shell("a", { threadLink: local, threadLinks: [local, remote] });
  const input = {
    thread,
    supported: true,
    remoteSupported: true,
    permitted: true,
    localPeerLabel: () => "B",
  };

  it("names and targets the remaining local peer when a remote link ends", () => {
    // Remote entries can still be in the shell while the capability change propagates.
    expect(threadLinkActionMenuItems({ ...input, remoteSupported: false })).toEqual([
      { id: `open-linked-chat:${local.id}`, label: "Open B", icon: "square-arrow-out-up-right" },
      { id: `unlink-chat:${local.id}`, label: "Unlink B", icon: "unlink-2", destructive: true },
    ]);
  });

  it("offers no way to start a link without the remote capability, and keeps Unlink on a linked chat", () => {
    // Owner's rule: with links to other computers off, the app does not offer linking at all.
    const unlinked = shell("c");
    expect(
      threadLinkActionMenuItems({ ...input, thread: unlinked, remoteSupported: false }),
    ).toEqual([]);
    expect(
      threadLinkActionMenuItems({ ...input, thread: unlinked, remoteSupported: true }),
    ).toEqual([{ id: "link-chat", label: "Link to another chat…", icon: "link-2" }]);
    // A chat that already has a link can still see and end it.
    const items = threadLinkActionMenuItems({ ...input, remoteSupported: false });
    expect(items.some((item) => item.id === `unlink-chat:${local.id}`)).toBe(true);
    expect(items.some((item) => item.id === "link-chat")).toBe(false);
  });

  it("keeps each local link reachable with the remote capability off when a chat has two", () => {
    // Bug covered: the flat menu sent Open and Unlink to the first peer only, so the second
    // linked chat could not be opened or unlinked from this chat.
    const second = link("a", "c");
    const twoLocal = shell("a", { threadLink: local, threadLinks: [local, second, remote] });
    const labels: Record<string, string> = { b: "B", c: "C" };
    expect(
      threadLinkActionMenuItems({
        ...input,
        thread: twoLocal,
        remoteSupported: false,
        localPeerLabel: (peer) => labels[peer] ?? null,
      }),
    ).toEqual([
      {
        id: "linked-chats",
        label: "Linked chats",
        icon: "link-2",
        children: [local, second].map((entry, index) => ({
          id: `linked-chat:${entry.id}`,
          label: index === 0 ? "B" : "C",
          children: [
            {
              id: `open-linked-chat:${entry.id}`,
              label: index === 0 ? "Open B" : "Open C",
              icon: "square-arrow-out-up-right",
            },
            {
              id: `unlink-chat:${entry.id}`,
              label: index === 0 ? "Unlink B" : "Unlink C",
              icon: "unlink-2",
              destructive: true,
            },
          ],
        })),
      },
    ]);
  });

  it("nests Open, Link settings and Unlink per link when a chat has several links", () => {
    expect(threadLinkActionMenuItems(input)).toEqual([
      {
        id: "linked-chats",
        label: "Linked chats",
        icon: "link-2",
        children: [
          {
            id: `linked-chat:${local.id}`,
            label: "B",
            children: [
              {
                id: `open-linked-chat:${local.id}`,
                label: "Open B",
                icon: "square-arrow-out-up-right",
              },
              {
                id: `unlink-chat:${local.id}`,
                label: "Unlink B",
                icon: "unlink-2",
                destructive: true,
              },
            ],
          },
          {
            id: `linked-chat:${remote.id}`,
            label: "Workstation",
            children: [
              {
                id: `link-settings:${remote.id}`,
                label: "Link settings for Workstation…",
                icon: "settings",
              },
              {
                id: `unlink-chat:${remote.id}`,
                label: "Unlink Workstation",
                icon: "unlink-2",
                destructive: true,
              },
            ],
          },
        ],
      },
      { id: "link-chat", label: "Link to another chat…", icon: "link-2" },
    ]);
  });

  it("keeps Link to another chat available until four links and removes it at four", () => {
    expect(parseThreadLinkActionId("link-chat")).toEqual({ action: "link-chat" });
    expect(threadLinkActionMenuItems(input).some((item) => item.id === "link-chat")).toBe(true);
    const links = [link("a", "b"), link("a", "c"), link("a", "d"), remoteLink("remote-4")];
    const full = shell("a", { threadLink: links[0]!, threadLinks: links });
    expect(
      threadLinkActionMenuItems({ ...input, thread: full }).some((item) => item.id === "link-chat"),
    ).toBe(false);
  });

  it("parses remote menu actions with their link id", () => {
    expect(parseThreadLinkActionId(`link-settings:${remote.id}`)).toEqual({
      action: "settings",
      linkId: remote.id,
    });
    expect(parseThreadLinkActionId(`unlink-chat:${remote.id}`)).toEqual({
      action: "unlink",
      linkId: remote.id,
    });
    expect(parseThreadLinkActionId(`open-linked-chat:${local.id}`)).toEqual({
      action: "open",
      linkId: local.id,
    });
  });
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

  it.each([
    ["openrouter/anthropic/claude-opus-5.5", "Claude Opus 5.5"],
    ["openrouter/z-ai/glm-5.4", "GLM 5.4"],
    ["gpt-6.1-sol", "GPT-6.1-Sol"],
    ['{"model":"a/b"}', '{"model":"a/b"}'],
  ])("names a model whose account is gone, not its id: %s", (model, name) => {
    expect(linkModelDisplayName({ instanceId: ProviderInstanceId.make("gone"), model }, [])).toBe(
      name,
    );
  });
});

describe("linkWriteWarning", () => {
  it("says write access includes code that runs on install, build, test or commit", () => {
    expect(linkWriteWarning("Ana")).toContain(
      "code that runs when you or your agent install, build, test, or commit",
    );
  });
});

describe("pendingRemoteLinkMatchCode", () => {
  it("returns the live shell matchCode, falls back to initialMatchCode, and never returns blank", () => {
    const pendingWithCode = {
      id: CommandId.make("link-pending"),
      anchorThreadId: ThreadId.make("a"),
      memberIds: [ThreadId.make("a")],
      remote: {
        role: "dialer" as const,
        audience: "own" as const,
        peerName: "",
        peerWorking: false,
        policy: { incoming: "deliver" as const, folder: "read" as const, showModel: true },
        state: "pending" as const,
        matchCode: "4821",
      },
    };
    const pendingWithoutCode = {
      ...pendingWithCode,
      id: CommandId.make("link-no-code"),
      remote: { ...pendingWithCode.remote, matchCode: undefined },
    };
    const thread = shell("a", {
      threadLink: pendingWithCode,
      threadLinks: [pendingWithCode, pendingWithoutCode],
    });
    expect(pendingRemoteLinkMatchCode(thread, "link-pending", undefined)).toBe("4821");
    expect(pendingRemoteLinkMatchCode(thread, "link-pending", "9999")).toBe("4821");
    expect(pendingRemoteLinkMatchCode(thread, "link-no-code", "7391")).toBe("7391");
    expect(pendingRemoteLinkMatchCode(thread, "link-no-code", "")).toBeNull();
    expect(pendingRemoteLinkMatchCode(thread, "link-no-code", "   ")).toBeNull();
    expect(pendingRemoteLinkMatchCode(thread, "link-no-code", undefined)).toBeNull();
  });
});

describe("createPendingRemoteLinkInviteStore", () => {
  it("pre-fills in memory from t3code:// and https:// invite links, rejects query secrets, tracks subscribers, and clears cleanly", () => {
    let clock = 1_000_000;
    const store = createPendingRemoteLinkInviteStore({ now: () => clock });
    let notifications = 0;
    expect(store.hasSubscribers()).toBe(false);
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    expect(store.hasSubscribers()).toBe(true);

    expect(store.get()).toBeNull();

    // Query-string secret is rejected without modifying state or notifying listeners.
    expect(store.receiveDeepLink("sshcode://link/box.example.dev?v=1&s=LEAKED")).toBeNull();
    expect(store.get()).toBeNull();
    expect(notifications).toBe(0);

    // Valid custom-scheme deep link pre-fills canonical HTTPS inviteUrl without auto-accepting.
    const fromScheme = store.receiveDeepLink("sshcode://link/Box.Example.Dev#v=1&s=ABCDEFGHJKLM");
    expect(fromScheme).toEqual({
      seq: 1,
      inviteUrl: "https://box.example.dev/link#v=1&s=ABCDEFGHJKLM",
      origin: "https://box.example.dev",
      host: "box.example.dev",
      receivedAt: clock,
      expiresAt: clock + PENDING_REMOTE_LINK_INVITE_TTL_MS,
    });
    expect(store.get()).toEqual(fromScheme);
    expect(notifications).toBe(1);

    // Direct HTTPS invite (e.g. macOS default-browser handoff) also pre-fills with next seq.
    clock += 5_000;
    const fromHttps = store.receiveDeepLink("https://other.example.dev/link#v=1&s=NEXTSECRET");
    expect(fromHttps?.seq).toBe(2);
    expect(fromHttps?.inviteUrl).toBe("https://other.example.dev/link#v=1&s=NEXTSECRET");
    expect(fromHttps?.host).toBe("other.example.dev");
    expect(fromHttps?.receivedAt).toBe(clock);
    expect(fromHttps?.expiresAt).toBe(clock + PENDING_REMOTE_LINK_INVITE_TTL_MS);
    expect(notifications).toBe(2);

    store.clear();
    expect(store.get()).toBeNull();
    expect(notifications).toBe(3);

    // Clearing again is a no-op.
    store.clear();
    expect(notifications).toBe(3);
    unsubscribe();
    expect(store.hasSubscribers()).toBe(false);
  });

  it("expires an unconsumed pending invite automatically after ~10 minutes", () => {
    vi.useFakeTimers();
    try {
      const store = createPendingRemoteLinkInviteStore();
      let notifications = 0;
      const unsubscribe = store.subscribe(() => {
        notifications += 1;
      });
      store.receiveDeepLink("sshcode://link/box.example.dev#v=1&s=EXPIRINGSECRET");
      expect(store.get()?.host).toBe("box.example.dev");
      expect(notifications).toBe(1);

      // Still valid 1 ms before TTL.
      vi.advanceTimersByTime(PENDING_REMOTE_LINK_INVITE_TTL_MS - 1);
      expect(store.get()?.host).toBe("box.example.dev");
      expect(notifications).toBe(1);

      // Automatically cleared and subscribers notified at TTL (10 minutes).
      vi.advanceTimersByTime(1);
      expect(store.get()).toBeNull();
      expect(notifications).toBe(2);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});
