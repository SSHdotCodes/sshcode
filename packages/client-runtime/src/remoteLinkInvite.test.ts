import type { EnvironmentThreadShell } from "./state/models.ts";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  remoteLinkInviteChats,
  remoteLinkInviteNote,
  remoteLinkInviteRequest,
} from "./threadLinks.ts";

const mac = EnvironmentId.make("mac");
const old = EnvironmentId.make("old");

function chat(
  id: string,
  updatedAt: string,
  overrides: Partial<{
    environmentId: EnvironmentId;
    subagent: boolean;
    archivedAt: string | null;
  }> = {},
) {
  return {
    id: ThreadId.make(id),
    environmentId: overrides.environmentId ?? mac,
    title: id,
    updatedAt,
    archivedAt: overrides.archivedAt ?? null,
    deletedAt: null,
    lineage: { relationshipToParent: overrides.subagent ? "subagent" : null },
    source: {},
  } as unknown as EnvironmentThreadShell;
}

describe("remoteLinkInviteChats", () => {
  const computers = new Map([
    [mac, { settings: { remoteLinks: false } }],
    [old, { settings: {} }],
  ]);

  it("offers top-level chats on computers that can link, newest first", () => {
    const chats = remoteLinkInviteChats(
      [
        chat("older", "2026-12-01T00:00:00Z"),
        chat("subagent", "2026-12-03T00:00:00Z", { subagent: true }),
        chat("archived", "2026-12-03T00:00:00Z", { archivedAt: "2026-12-03T00:00:00Z" }),
        chat("unsupported", "2026-12-03T00:00:00Z", { environmentId: old }),
        chat("not-connected", "2026-12-03T00:00:00Z", {
          environmentId: EnvironmentId.make("gone"),
        }),
        chat("newest", "2026-12-02T00:00:00Z"),
      ],
      computers,
    );
    expect(chats.map((entry) => entry.id)).toEqual(["newest", "older"]);
  });

  it("offers at most six", () => {
    const shells = Array.from({ length: 9 }, (_, index) =>
      chat(`chat-${index}`, `2026-12-0${index + 1}T00:00:00Z`),
    );
    const chats = remoteLinkInviteChats(shells, computers);
    expect(chats.map((entry) => entry.id)).toEqual([
      "chat-8",
      "chat-7",
      "chat-6",
      "chat-5",
      "chat-4",
      "chat-3",
    ]);
  });
});

describe("remoteLinkInviteRequest", () => {
  const base = {
    commandId: CommandId.make("command"),
    threadId: ThreadId.make("chat"),
    inviteUrl: "https://mac.example.ts.net/link#v=1&s=SECRET123",
    audience: "other" as const,
  };

  it("turns linking on only when the computer has it off", () => {
    expect(remoteLinkInviteRequest({ ...base, writing: false, remoteLinks: false })).toEqual({
      action: "paste-invite",
      ...base,
      enableRemoteLinks: true,
    });
    expect(remoteLinkInviteRequest({ ...base, writing: false, remoteLinks: true })).toEqual({
      action: "paste-invite",
      ...base,
    });
  });

  it("asks for folder writes only when the computer allows them", () => {
    expect(remoteLinkInviteRequest({ ...base, writing: true, remoteLinks: true })).toEqual({
      action: "paste-invite",
      ...base,
      folderWrite: true,
    });
  });
});

describe("remoteLinkInviteNote", () => {
  it("says what approval opens instead of promising nothing is shared", () => {
    expect(remoteLinkInviteNote(true)).toContain("change files in its folder");
    expect(remoteLinkInviteNote(false)).toContain("read files in its folder");
    expect(remoteLinkInviteNote(true)).not.toContain("Nothing is shared");
  });
});
