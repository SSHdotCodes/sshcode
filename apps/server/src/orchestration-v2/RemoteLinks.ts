import {
  EventId,
  LINK_LIMITS,
  type LinkFactsFrame,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadLinkRemote,
  type ThreadLinkRemoteAudience,
  type ThreadLinkRemoteEndedReason,
  type ThreadLinkRemotePolicy,
} from "@t3tools/contracts";
import { linkPeerTitle, plainLinkText } from "@t3tools/provider-core/server/linkedPeerText";
import { readLinkFolderAccess } from "@t3tools/shared/linkFrames";
import type * as DateTime from "effect/DateTime";

export {
  isRemoteLink,
  REMOTE_LINK_PROVIDER,
  remoteLinkAddress,
  remoteLinkAwareness,
  remoteLinkIdOf,
  remoteLinkPeer,
  type RemoteThreadLink,
} from "./ThreadLinks.ts";
import { linkNoticeItemId } from "./ThreadLinks.ts";

// Pure rules for a link whose peer is a chat on another computer (design §6.3, §6.4, §11).

export const REMOTE_LINK_PENDING_APPROVAL_MESSAGE =
  "The other computer has not approved this link yet.";
export const REMOTE_LINK_PENDING_NOTICE = "Waiting for approval on the other computer";
export const REMOTE_LINK_APPROVED_NOTICE = "The other computer approved this link";

/**
 * Defaults: each side sets and enforces its own, and can lower any of them per link. Another
 * person's computer starts as open as one's own (owner's choice, 2026-11-30): messages are
 * delivered without a review step and the model name is shown.
 */
export function defaultRemotePolicy(
  _audience: ThreadLinkRemoteAudience,
  folderWrite = false,
): ThreadLinkRemotePolicy {
  return {
    incoming: "deliver",
    folder: "read",
    showModel: true,
    ...(folderWrite ? { folderWrite } : {}),
  };
}

const encoder = new TextEncoder();

/** Why an incoming or outgoing message text is refused: UTF-8 ≤16 KiB, no NUL. */
export function remoteMessageProblem(text: string): "size" | undefined {
  if (text.length === 0 || text.includes("\u0000")) return "size";
  return encoder.encode(text).byteLength > LINK_LIMITS.messageBytes ? "size" : undefined;
}

/**
 * The peer's facts applied to this side's record. While pending, only the facts that came with
 * the request count, so the approval card cannot change under the owner; afterwards only a
 * newer revision does.
 */
export function withPeerFacts(
  remote: ThreadLinkRemote,
  facts: LinkFactsFrame,
): ThreadLinkRemote | undefined {
  if (remote.state === "ended" || remote.state === "invited") return undefined;
  if (remote.peerFactsRev !== undefined) {
    if (remote.state === "pending" || facts.rev <= remote.peerFactsRev) return undefined;
  }
  const { peerModel: _model, peerFolder: _folder, ...rest } = remote;
  const model = facts.model === undefined ? "" : plainLinkText(facts.model).slice(0, 80);
  const access = readLinkFolderAccess(facts);
  const label = facts.folder === undefined ? "" : linkPeerTitle(facts.folder.label);
  return {
    ...rest,
    peerName: plainLinkText(facts.name) === "" ? "" : linkPeerTitle(facts.name),
    peerWorking: facts.working,
    peerFactsRev: facts.rev,
    ...(model === "" ? {} : { peerModel: model }),
    ...(access === "off" || facts.folder === undefined
      ? {}
      : {
          peerFolder: {
            label,
            access: "read" as const,
            ...(access === "write" ? { write: true } : {}),
          },
        }),
  };
}

/** The row each chat gets when its remote link ends, by why it ended. */
export function remoteEndedNotice(peerName: string, reason: ThreadLinkRemoteEndedReason) {
  const peer = `“${linkPeerTitle(peerName)}”`;
  switch (reason) {
    case "encryption":
      return `Link with ${peer} ended: this computer now requires end-to-end encryption`;
    case "peer-encryption":
      return `Link with ${peer} ended: the other computer now requires end-to-end encryption`;
    case "peer-unlinked":
      return `The other side ended the link with ${peer}`;
    case "declined":
      return "The other side declined";
    case "silent":
      return `Link with ${peer} ended: 30 days without contact`;
    case "expired":
      return "The link invite expired";
  }
}

/** A system row in `thread` about one of its remote links. */
export function remoteLinkNotice(
  key: string,
  thread: Pick<OrchestrationV2AppThread, "id">,
  message: string,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  const id = linkNoticeItemId(key, thread.id);
  return {
    id: EventId.make(`notice:${id}`),
    threadId: thread.id,
    type: "turn-item.updated",
    occurredAt: now,
    payload: {
      id,
      threadId: thread.id,
      type: "system_notice",
      message,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

/** Rows for what the other computer said about one of this side's messages. */
export function remoteRefusalNotice(peerName: string, reason: string) {
  const peer = `“${linkPeerTitle(peerName)}”`;
  switch (reason) {
    case "rate":
      return `${peer} takes only so many messages at a time. The rest go out by themselves.`;
    case "size":
      return `${peer} refused a message: too long`;
    case "busy":
      return `${peer} can’t take messages right now. Yours go out by themselves once it can.`;
    case "version":
      return "The other SSHCode is too old for linking.";
    default:
      return `${peer} refused a message`;
  }
}
