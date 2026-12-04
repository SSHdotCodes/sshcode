import type { CommandId, OrchestrationV2AppThread, ThreadId, ThreadLink } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { isRemoteLink, linksOf, remoteLinkFolderAccess } from "./ThreadLinks.ts";

export class ThreadLinkFiles extends Context.Service<
  ThreadLinkFiles,
  {
    readonly toolListed: (threadId: ThreadId) => boolean;
    readonly remoteFolderAccess: (
      threadId: ThreadId,
      linkId: CommandId,
    ) => "read" | "write" | undefined;
    readonly toolListChanges: Stream.Stream<ReadonlyArray<ThreadId>>;
    /** Apply all chat records from one commit before notifying either side. */
    readonly remember: (threads: ReadonlyArray<OrchestrationV2AppThread>) => Effect.Effect<void>;
    /** The remote link service owns the switch, encryption and transport checks. */
    readonly setRemoteAvailable: (available: boolean) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadLinkFiles") {}

const make = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<ReadonlyArray<ThreadId>>();
  const linked = new Map<
    ThreadId,
    { readonly canCall: boolean; readonly links: ReadonlyArray<ThreadLink> }
  >();
  const advertised = new Map<ThreadId, string>();
  let remoteAvailable = false;

  const grants = (threadId: ThreadId) => {
    const own = linked.get(threadId);
    if (!own?.canCall) return [];
    return own.links.flatMap((link) => {
      if (isRemoteLink(link)) {
        const access = remoteAvailable ? remoteLinkFolderAccess(link) : undefined;
        return access === undefined ? [] : [`${link.id}:${access}`];
      }
      // A local call returns a pointer (or "has no folder") if the peer still holds the link.
      const peerId = link.memberIds.find((id) => id !== threadId);
      return peerId !== undefined && linked.get(peerId)?.links.some((peer) => peer.id === link.id)
        ? [`${link.id}:local`]
        : [];
    });
  };

  const updateListed = (threadIds: Iterable<ThreadId>) => {
    const changed = [];
    for (const id of threadIds) {
      const next = grants(id).join(",");
      if (next === (advertised.get(id) ?? "")) continue;
      if (next === "") advertised.delete(id);
      else advertised.set(id, next);
      changed.push(id);
    }
    if (changed.length > 0) PubSub.publishUnsafe(changes, changed);
  };

  return ThreadLinkFiles.of({
    toolListed: (threadId) => advertised.has(threadId),
    remoteFolderAccess: (threadId, linkId) => {
      const own = linked.get(threadId);
      if (!remoteAvailable || !own?.canCall) return undefined;
      const link = own.links.find(({ id }) => id === linkId);
      return isRemoteLink(link) ? remoteLinkFolderAccess(link) : undefined;
    },
    toolListChanges: Stream.fromPubSub(changes),
    remember: (threads) =>
      Effect.sync(() => {
        const affected = new Set<ThreadId>();
        for (const thread of threads) {
          const links = linksOf(thread);
          affected.add(thread.id);
          for (const link of [...(linked.get(thread.id)?.links ?? []), ...links]) {
            for (const memberId of link.memberIds) affected.add(memberId);
          }
          if (thread.deletedAt !== null || links.length === 0) linked.delete(thread.id);
          else
            linked.set(thread.id, {
              canCall:
                thread.archivedAt === null && thread.lineage.relationshipToParent !== "subagent",
              links,
            });
        }
        updateListed(affected);
      }),
    setRemoteAvailable: (available) =>
      Effect.sync(() => {
        if (remoteAvailable === available) return;
        remoteAvailable = available;
        updateListed(linked.keys());
      }),
  });
});

export const layer = Layer.effect(ThreadLinkFiles, make);
