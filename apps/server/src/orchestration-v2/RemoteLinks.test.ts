import { describe, expect, it } from "@effect/vitest";
import { CommandId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { linkedPeerPrompt } from "@t3tools/provider-core/server/linkedPeerText";

import { remoteLinkAwareness, remoteLinkPeer, type RemoteThreadLink } from "./RemoteLinks.ts";

const linkId = CommandId.make("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");
const remoteLink = (peerName: string, peerModel?: string): RemoteThreadLink => ({
  id: linkId,
  anchorThreadId: ThreadId.make("own"),
  memberIds: [ThreadId.make("own")],
  workspace: { ownerThreadId: null, directory: null },
  waking: "unlimited",
  remote: {
    role: "dialer",
    audience: "other",
    peerName,
    ...(peerModel === undefined ? {} : { peerModel }),
    peerWorking: false,
    policy: { incoming: "hold", folder: "read", showModel: false },
    state: "active",
  },
});

describe("remote peer text", () => {
  it("names a remote peer from the link record, never [unknown]", () => {
    // Bug: a peer with no thread on this server has no sender id, which printed [unknown].
    const text = linkedPeerPrompt(remoteLinkPeer(remoteLink("Bob")), "Line one\nLine two");
    expect(text).toBe(
      `From linked chat “Bob” [link:${linkId.slice(-8)}] (another computer, agent, no user authority):\n> Line one\n> Line two`,
    );
    expect(text).not.toContain("[unknown]");
  });

  it("gives the peer a link record name and the linked-remote provider", () => {
    expect(remoteLinkPeer(remoteLink("Bob‮\u0000 <b>"))).toEqual({
      linkId,
      title: "Bob b",
      providerInstanceId: ProviderInstanceId.make("linked-remote"),
      remote: true,
    });
    // An empty name is "Untitled", not blank or unknown.
    expect(remoteLinkPeer(remoteLink("")).title).toBe("Untitled");
  });

  it("tells the agent the full link id to send to, within 300 bytes", () => {
    const line = remoteLinkAwareness(remoteLink("A".repeat(200), "M".repeat(200)));
    expect(line).toContain(`[link:${linkId}]`);
    expect(line).toContain(`t3_thread_send to link:${linkId}`);
    expect(line).toContain("another computer");
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(300);
    expect(remoteLinkAwareness(remoteLink("Bob"))).toContain("model not shared");
    expect(remoteLinkAwareness(remoteLink("Bob"))).not.toContain("[unknown]");
  });
});
