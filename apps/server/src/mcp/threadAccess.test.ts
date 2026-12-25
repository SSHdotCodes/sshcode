import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { reachesOtherPerson } from "../orchestration-v2/ThreadLinks.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  ATTACHED_CHAT_CLOSED,
  LINKED_SEND_DENIED,
  allowedAttachmentThreadIdsForCaller,
  allowedThreadIdsForCaller,
  assertTargetWithinLimits,
  callerAttachmentAccess,
  callerThreadAccess,
  isTargetAllowedForCaller,
  parseThreadReference,
  refuseOutsideLinkedTree,
  requireAttachedChatOpen,
  resolveTaskThreadReference,
} from "./threadAccess.ts";

it.effect("identifies the target and caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:above-caller");
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(threadId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(threadId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect(
  "filters a project listing for a locally linked caller without per-thread shell lookups",
  () =>
    Effect.gen(function* () {
      const leftId = ThreadId.make("thread:perf-left");
      const rightId = ThreadId.make("thread:perf-right");
      const leftSubId = ThreadId.make("thread:perf-left-sub");
      const rightSubId = ThreadId.make("thread:perf-right-sub");
      const rightGrandSubId = ThreadId.make("thread:perf-right-grandsub");
      const linkId = CommandId.make("link:perf-pair");

      const left: OrchestrationV2ThreadShell = {
        ...liveThreadShell(leftId),
        threadLink: { id: linkId, memberIds: [leftId, rightId], anchorThreadId: leftId },
      };
      const right: OrchestrationV2ThreadShell = {
        ...liveThreadShell(rightId),
        threadLink: { id: linkId, memberIds: [leftId, rightId], anchorThreadId: leftId },
      };
      const leftSub: OrchestrationV2ThreadShell = {
        ...liveThreadShell(leftSubId),
        lineage: { rootThreadId: leftId, parentThreadId: leftId, relationshipToParent: "subagent" },
      };
      const rightSub: OrchestrationV2ThreadShell = {
        ...liveThreadShell(rightSubId),
        lineage: {
          rootThreadId: rightId,
          parentThreadId: rightId,
          relationshipToParent: "subagent",
        },
      };
      const rightGrandSub: OrchestrationV2ThreadShell = {
        ...liveThreadShell(rightGrandSubId),
        lineage: {
          rootThreadId: rightId,
          parentThreadId: rightSubId,
          relationshipToParent: "subagent",
        },
      };
      const outsiders = Array.from({ length: 25 }, (_, index) =>
        liveThreadShell(ThreadId.make(`thread:perf-outsider-${index}`)),
      );
      const all = [left, right, leftSub, rightSub, rightGrandSub, ...outsiders];
      const listed = new Map<ThreadId, OrchestrationV2ThreadShell>(
        all.map((shell) => [shell.id, shell]),
      );

      let shellReads = 0;
      const threads = {
        getThreadShell: (id: ThreadId) =>
          Effect.sync(() => {
            shellReads += 1;
            return listed.get(id) ?? null;
          }),
        mayHaveThreadLink: () => Effect.succeed(true),
      };

      const access = yield* callerThreadAccess(threads, left);
      expect(access.restricted).toBe(true);
      const visible: ThreadId[] = [];
      for (const candidate of all) {
        if (
          yield* isTargetAllowedForCaller(threads, access, left, candidate.id, candidate, listed)
        ) {
          visible.push(candidate.id);
        }
      }

      expect(visible).toEqual([leftId, rightId, leftSubId, rightSubId, rightGrandSubId]);
      expect(shellReads).toBe(0);
    }),
);

it.effect(
  "reads deleted ancestor lineage so a normal fork of a deleted chat stays unrestricted while shared/linked descendants stay restricted",
  () =>
    Effect.gen(function* () {
      const otherSharedId = ThreadId.make("thread:del-other-shared");
      const deletedRootId = ThreadId.make("thread:del-unshared-root");
      const deletedMidId = ThreadId.make("thread:del-unshared-mid");
      const liveForkId = ThreadId.make("thread:del-live-fork");

      const sharedGrandId = ThreadId.make("thread:del-shared-grand");
      const deletedSharedMidId = ThreadId.make("thread:del-shared-mid");
      const forkUnderSharedId = ThreadId.make("thread:del-fork-under-shared");

      const deletedSharedParentId = ThreadId.make("thread:del-shared-parent");
      const forkOfDeletedSharedId = ThreadId.make("thread:del-fork-of-deleted-shared");

      const linkedRootId = ThreadId.make("thread:del-linked-root");
      const linkedPeerId = ThreadId.make("thread:del-linked-peer");
      const deletedLinkedSubId = ThreadId.make("thread:del-linked-sub");
      const grandSubUnderLinkedId = ThreadId.make("thread:del-grandsub-under-linked");

      const missingParentId = ThreadId.make("thread:del-truly-missing");
      const orphanForkId = ThreadId.make("thread:del-orphan-fork");

      const deletedAt = DateTime.makeUnsafe("2026-12-03T12:00:00.000Z");

      const deletedRoot: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedRootId),
        deletedAt,
      };
      const deletedMid: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedMidId),
        deletedAt,
        lineage: {
          rootThreadId: deletedRootId,
          parentThreadId: deletedRootId,
          relationshipToParent: "fork",
        },
      };
      const liveFork: OrchestrationV2ThreadShell = {
        ...liveThreadShell(liveForkId),
        lineage: {
          rootThreadId: deletedRootId,
          parentThreadId: deletedMidId,
          relationshipToParent: "fork",
        },
      };

      const sharedGrand = liveThreadShell(sharedGrandId);
      const deletedSharedMid: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedSharedMidId),
        deletedAt,
        lineage: {
          rootThreadId: sharedGrandId,
          parentThreadId: sharedGrandId,
          relationshipToParent: "fork",
        },
      };
      const forkUnderShared: OrchestrationV2ThreadShell = {
        ...liveThreadShell(forkUnderSharedId),
        lineage: {
          rootThreadId: sharedGrandId,
          parentThreadId: deletedSharedMidId,
          relationshipToParent: "fork",
        },
      };

      const deletedSharedParent: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedSharedParentId),
        deletedAt,
      };
      const forkOfDeletedShared: OrchestrationV2ThreadShell = {
        ...liveThreadShell(forkOfDeletedSharedId),
        lineage: {
          rootThreadId: deletedSharedParentId,
          parentThreadId: deletedSharedParentId,
          relationshipToParent: "fork",
        },
      };

      const linkId = CommandId.make("link:del-test");
      const linkedRoot: OrchestrationV2ThreadShell = {
        ...liveThreadShell(linkedRootId),
        threadLink: {
          id: linkId,
          memberIds: [linkedRootId, linkedPeerId],
          anchorThreadId: linkedRootId,
        },
      };
      const deletedLinkedSub: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedLinkedSubId),
        deletedAt,
        lineage: {
          rootThreadId: linkedRootId,
          parentThreadId: linkedRootId,
          relationshipToParent: "subagent",
        },
      };
      const grandSubUnderLinked: OrchestrationV2ThreadShell = {
        ...liveThreadShell(grandSubUnderLinkedId),
        lineage: {
          rootThreadId: linkedRootId,
          parentThreadId: deletedLinkedSubId,
          relationshipToParent: "subagent",
        },
      };

      const orphanFork: OrchestrationV2ThreadShell = {
        ...liveThreadShell(orphanForkId),
        lineage: {
          rootThreadId: missingParentId,
          parentThreadId: missingParentId,
          relationshipToParent: "fork",
        },
      };

      const allNodes = new Map<ThreadId, OrchestrationV2ThreadShell>(
        [
          deletedRoot,
          deletedMid,
          liveFork,
          sharedGrand,
          deletedSharedMid,
          forkUnderShared,
          deletedSharedParent,
          forkOfDeletedShared,
          linkedRoot,
          deletedLinkedSub,
          grandSubUnderLinked,
          orphanFork,
        ].map((node) => [node.id, node]),
      );

      // Mirrors real ProjectionStore: getThreadShell returns null for deleted threads,
      // while getThreadLineageNode still returns the soft-deleted row.
      const threads = {
        getThreadShell: (id: ThreadId) => {
          const node = allNodes.get(id);
          return Effect.succeed(node !== undefined && node.deletedAt === null ? node : null);
        },
        getThreadLineageNode: (id: ThreadId) => Effect.succeed(allNodes.get(id) ?? null),
        mayHaveThreadLink: () => Effect.succeed(true),
      };

      // Normal fork of a deleted unshared chain is UNRESTRICTED even while other shares/links live.
      expect(yield* callerThreadAccess(threads, liveFork)).toEqual({ restricted: false });

      // Subagent of a deleted subagent under a LIVE linked root stays RESTRICTED, and only the
      // live ancestor (linkedRoot) is allowed, not the deleted middle subagent.
      const subLinkedAccess = yield* callerThreadAccess(threads, grandSubUnderLinked);
      expect(subLinkedAccess).toMatchObject({ restricted: true });
      if (subLinkedAccess.restricted) {
        expect(subLinkedAccess.allowedAncestors.has(linkedRootId)).toBe(true);
        expect(subLinkedAccess.allowedAncestors.has(deletedLinkedSubId)).toBe(false);
      }
    }),
);

it.effect(
  "keeps peer-ended remote links binding until unlinked while releasing declined/encryption/silent/expired links and expired invites at once",
  () =>
    Effect.gen(function* () {
      const chatId = ThreadId.make("thread:ended-link-chat");
      const subId = ThreadId.make("thread:ended-link-sub");
      const peerId = ThreadId.make("thread:ended-link-peer");
      const peerSubId = ThreadId.make("thread:ended-link-peer-sub");

      const makeRemote = (
        state: "invited" | "pending" | "active" | "ended",
        extra?: {
          readonly endedReason?:
            | "declined"
            | "peer-unlinked"
            | "encryption"
            | "peer-encryption"
            | "silent"
            | "expired";
          readonly inviteExpiresAt?: string;
        },
      ) => ({
        id: CommandId.make(`link:${state}:${extra?.endedReason ?? "none"}`),
        anchorThreadId: chatId,
        memberIds: [chatId],
        remote: {
          role: "host" as const,
          audience: "other" as const,
          peerName: "Remote",
          peerWorking: false,
          policy: { incoming: "deliver" as const, folder: "off" as const, showModel: false },
          state,
          ...(extra?.endedReason === undefined ? {} : { endedReason: extra.endedReason }),
          ...(extra?.inviteExpiresAt === undefined
            ? {}
            : { inviteExpiresAt: extra.inviteExpiresAt }),
        },
      });

      const makeThreads = (root: OrchestrationV2ThreadShell, child: OrchestrationV2ThreadShell) => {
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [root.id, root],
          [child.id, child],
        ]);
        return {
          getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
          mayHaveThreadLink: () => Effect.succeed(true),
        };
      };

      const sub: OrchestrationV2ThreadShell = {
        ...liveThreadShell(subId),
        lineage: { rootThreadId: chatId, parentThreadId: chatId, relationshipToParent: "subagent" },
      };

      // Non-peer ended reasons release both the chat and its subagent at once.
      for (const endedReason of ["declined", "encryption", "silent", "expired"] as const) {
        const endedLink = makeRemote("ended", { endedReason });
        const root: OrchestrationV2ThreadShell = {
          ...liveThreadShell(chatId),
          threadLink: endedLink,
          threadLinks: [endedLink],
        };
        const threads = makeThreads(root, sub);
        expect(yield* callerThreadAccess(threads, root), `ended root (${endedReason})`).toEqual({
          restricted: false,
        });
        expect(yield* callerThreadAccess(threads, sub), `ended sub (${endedReason})`).toEqual({
          restricted: false,
        });
      }

      // Peer-ended links (and missing endedReason) MUST remain binding until the owner unlinks.
      for (const endedReason of ["peer-unlinked", "peer-encryption", undefined] as const) {
        const peerEndedLink = makeRemote("ended", endedReason === undefined ? {} : { endedReason });
        const root: OrchestrationV2ThreadShell = {
          ...liveThreadShell(chatId),
          threadLink: peerEndedLink,
          threadLinks: [peerEndedLink],
        };
        const threads = makeThreads(root, sub);
        expect(
          yield* callerThreadAccess(threads, root),
          `peer-ended root (${endedReason ?? "missing"})`,
        ).toMatchObject({ restricted: true });
        expect(
          yield* callerThreadAccess(threads, sub),
          `peer-ended sub (${endedReason ?? "missing"})`,
        ).toMatchObject({ restricted: true });

        // A local link peer's subagent holding a peer-ended remote link stays out of reach
        // under both isTargetAllowedForCaller and allowedThreadIdsForCaller.
        const localLink = {
          id: CommandId.make("link:local-peer-check"),
          anchorThreadId: chatId,
          memberIds: [chatId, peerId],
        };
        const localCaller: OrchestrationV2ThreadShell = {
          ...liveThreadShell(chatId),
          threadLink: localLink,
          threadLinks: [localLink],
        };
        const localPeer: OrchestrationV2ThreadShell = {
          ...liveThreadShell(peerId),
          threadLink: localLink,
          threadLinks: [localLink],
        };
        const peerSubWithPeerEnded: OrchestrationV2ThreadShell = {
          ...liveThreadShell(peerSubId),
          lineage: {
            rootThreadId: peerId,
            parentThreadId: peerId,
            relationshipToParent: "subagent",
          },
          threadLink: peerEndedLink,
          threadLinks: [peerEndedLink],
        };
        const peerShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [localCaller.id, localCaller],
          [localPeer.id, localPeer],
          [peerSubWithPeerEnded.id, peerSubWithPeerEnded],
        ]);
        const peerThreads = {
          getThreadShell: (id: ThreadId) => Effect.succeed(peerShells.get(id) ?? null),
          getShellSnapshot: (filter?: { readonly subagentFamilyOf?: ThreadId }) =>
            Effect.succeed({
              threads:
                filter?.subagentFamilyOf === peerId
                  ? [localPeer, peerSubWithPeerEnded]
                  : [localCaller],
            } as never),
          mayHaveThreadLink: () => Effect.succeed(true),
        };
        const localAccess = yield* callerThreadAccess(peerThreads, localCaller);
        expect(
          yield* isTargetAllowedForCaller(peerThreads, localAccess, localCaller, peerSubId),
          `isTargetAllowedForCaller blocks peer-ended sub (${endedReason ?? "missing"})`,
        ).toBe(false);
        const allowedIds = yield* allowedThreadIdsForCaller(peerThreads, localAccess, localCaller);
        expect(allowedIds?.has(peerId)).toBe(true);
        expect(
          allowedIds?.has(peerSubId),
          `allowedThreadIdsForCaller blocks peer-ended sub (${endedReason ?? "missing"})`,
        ).toBe(false);
      }

      // An invited link whose inviteExpiresAt has already passed does not bind.
      const expiredInvite = makeRemote("invited", {
        inviteExpiresAt: "1970-01-01T00:00:00.000Z",
      });
      const expiredRoot: OrchestrationV2ThreadShell = {
        ...liveThreadShell(chatId),
        threadLink: expiredInvite,
        threadLinks: [expiredInvite],
      };
      expect(yield* callerThreadAccess(makeThreads(expiredRoot, sub), expiredRoot)).toEqual({
        restricted: false,
      });

      // Active, pending, unexpired invited, and local links STILL restrict — even alongside a
      // non-binding ended link (`declined`).
      const declinedLink = makeRemote("ended", { endedReason: "declined" });
      for (const liveLink of [
        makeRemote("active"),
        makeRemote("pending"),
        makeRemote("invited", { inviteExpiresAt: "2099-01-01T00:00:00.000Z" }),
        { id: CommandId.make("link:local"), anchorThreadId: chatId, memberIds: [chatId, peerId] },
      ]) {
        const root: OrchestrationV2ThreadShell = {
          ...liveThreadShell(chatId),
          threadLink: declinedLink,
          threadLinks: [declinedLink, liveLink],
        };
        const threads = makeThreads(root, sub);
        expect(yield* callerThreadAccess(threads, root)).toMatchObject({
          restricted: true,
        });
        expect(yield* callerThreadAccess(threads, sub)).toMatchObject({
          restricted: true,
        });
      }
    }),
);

it.effect(
  "handles Layer.mock ThreadManagementService with or without getThreadLineageNode without swallowing real defects",
  () =>
    Effect.gen(function* () {
      const sharedId = ThreadId.make("thread:mock-shared");
      const deletedParentId = ThreadId.make("thread:mock-deleted-parent");
      const childId = ThreadId.make("thread:mock-child");
      const deletedParent: OrchestrationV2ThreadShell = {
        ...liveThreadShell(deletedParentId),
        deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      };
      const child: OrchestrationV2ThreadShell = {
        ...liveThreadShell(childId),
        lineage: {
          rootThreadId: deletedParentId,
          parentThreadId: deletedParentId,
          relationshipToParent: "subagent",
        },
      };

      // 1. Layer.mock WITHOUT getThreadLineageNode: must not throw UnimplementedError, fails closed.
      const mockWithout = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
            mayHaveThreadLink: () => Effect.succeed(true),
          }),
        ),
      );
      expect(yield* callerThreadAccess(mockWithout, child)).toMatchObject({
        restricted: true,
      });

      // 2. Layer.mock WITH getThreadLineageNode: uses it to resolve the soft-deleted unshared parent.
      const mockWith = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
            getThreadLineageNode: (id: ThreadId) =>
              Effect.succeed(id === deletedParentId ? deletedParent : null),
            mayHaveThreadLink: () => Effect.succeed(true),
          }),
        ),
      );
      expect(yield* callerThreadAccess(mockWith, child)).toEqual({ restricted: false });

      // 3. Real defects inside an implemented getThreadLineageNode must NOT be swallowed.
      const mockDefect = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
            getThreadLineageNode: () => Effect.die(new Error("boom")),
            mayHaveThreadLink: () => Effect.succeed(true),
          }),
        ),
      );
      const accessExit = yield* Effect.exit(callerThreadAccess(mockDefect, child));
      expect(Exit.isFailure(accessExit)).toBe(true);
    }),
);

it("parseThreadReference URL-decodes t3-context:// and t3-thread:// URIs and preserves malformed or blank input", () => {
  expect(parseThreadReference("t3-context://v1/thread/thread_thread%3Adelegated%3A1")).toEqual({
    threadId: "thread:delegated:1",
  });
  expect(parseThreadReference("t3-context://v1/thread/thread%3Adelegated%3A1?x=1")).toEqual({
    threadId: "thread:delegated:1",
  });
  expect(parseThreadReference("t3-thread://v1/thread%3Adelegated%3A1")).toEqual({
    threadId: "thread:delegated:1",
  });
  expect(parseThreadReference("t3-context://v1/thread/thread_bad%ZZ")).toEqual({
    threadId: "bad%ZZ",
  });
  // Blank decoded ids must not become an empty threadId (which would make ThreadId.make throw).
  expect(parseThreadReference("t3-context://v1/thread/%20")).toEqual({
    threadId: "t3-context://v1/thread/%20",
  });
  expect(parseThreadReference("t3-context://v1/thread/thread_%20")).toEqual({
    threadId: "t3-context://v1/thread/thread_%20",
  });
  expect(parseThreadReference("t3-thread://v1/%20")).toEqual({
    threadId: "t3-thread://v1/%20",
  });
});

it.effect("a chat's address names it only on the computer that address is for", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService.pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(id === "thread-1" ? ({ id, deletedAt: null } as never) : null),
        }),
      ),
    );
    const here = EnvironmentId.make("env-here");
    const resolve = (reference: string) =>
      resolveTaskThreadReference(threads, undefined, reference as never, here);
    expect(yield* resolve("https://box.example/env-here/thread-1")).toBe("thread-1");
    const elsewhere = "https://box.example/env-other/thread-1";
    expect(yield* resolve(elsewhere)).toBe(elsewhere);
  }),
);

it.effect("resolveTaskThreadReference treats blank decoded URIs as no match without throwing", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService.pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
          getThreadRecords: () => Effect.succeed({ subagents: [] } as never),
        }),
      ),
    );
    const resolved = yield* resolveTaskThreadReference(
      threads,
      undefined,
      "t3-context://v1/thread/%20" as never,
    );
    expect(resolved).toBe("t3-context://v1/thread/%20");
  }),
);

it.effect(
  "allowedAttachmentThreadIdsForCaller includes same-tree parents, subagents, workflow siblings, and forks while excluding unrelated chats and isolating guest-shared forks",
  () =>
    Effect.gen(function* () {
      const rootId = ThreadId.make("att-root");
      const sub1Id = ThreadId.make("att-sub-1");
      const sub2Id = ThreadId.make("att-sub-2");
      const fork1Id = ThreadId.make("att-fork-1");
      const fork2SharedId = ThreadId.make("att-fork-2-shared");
      const fork2ChildId = ThreadId.make("att-fork-2-child");
      const unrelatedId = ThreadId.make("att-unrelated");

      const root = liveThreadShell(rootId);
      const sub1: OrchestrationV2ThreadShell = {
        ...liveThreadShell(sub1Id),
        lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "subagent" },
      };
      const sub2: OrchestrationV2ThreadShell = {
        ...liveThreadShell(sub2Id),
        lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "subagent" },
      };
      const fork1: OrchestrationV2ThreadShell = {
        ...liveThreadShell(fork1Id),
        lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "fork" },
      };
      const fork2Shared: OrchestrationV2ThreadShell = {
        ...liveThreadShell(fork2SharedId),
        lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "fork" },
      };
      const fork2Child: OrchestrationV2ThreadShell = {
        ...liveThreadShell(fork2ChildId),
        lineage: {
          rootThreadId: rootId,
          parentThreadId: fork2SharedId,
          relationshipToParent: "subagent",
        },
      };
      const unrelated = liveThreadShell(unrelatedId);
      const all = [root, sub1, sub2, fork1, fork2Shared, fork2Child, unrelated];

      const threads = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(all.find((s) => s.id === id) ?? null),
            mayHaveThreadLink: () => Effect.succeed(false),
            getShellSnapshot: (options) =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: all.filter((s) => {
                  if (options?.excludeSubagents) {
                    return s.lineage.relationshipToParent !== "subagent";
                  }
                  if (options?.subagentFamilyOf !== undefined) {
                    const target = all.find((x) => x.id === options.subagentFamilyOf);
                    return (
                      s.lineage.relationshipToParent === "subagent" &&
                      s.lineage.rootThreadId === target?.lineage.rootThreadId
                    );
                  }
                  return true;
                }),
                archivedThreads: [],
              }),
          }),
        ),
      );

      // Unshared subagent sees its whole tree (root, siblings, forks) with shared:false and never unrelated chats.
      const sub1Access = yield* callerAttachmentAccess(threads, sub1);
      expect(sub1Access.shared).toBe(false);
      const sub1Allowed = yield* allowedAttachmentThreadIdsForCaller(threads, sub1);
      expect(sub1Allowed.has(rootId)).toBe(true);
      expect(sub1Allowed.has(sub1Id)).toBe(true);
      expect(sub1Allowed.has(sub2Id)).toBe(true);
      expect(sub1Allowed.has(fork1Id)).toBe(true);
      expect(sub1Allowed.has(unrelatedId)).toBe(false);
    }),
);

it.effect(
  "pins local environment only for a live, unmoved copy and refuses moved or importing attached chats",
  () =>
    Effect.gen(function* () {
      const envHere = EnvironmentId.make("environment:here");
      const envOther = EnvironmentId.make("environment:other");
      const callerId = ThreadId.make("thread:f5-caller");
      const targetId = ThreadId.make("thread:f5-same-id");
      const runId = RunId.make("run:f5-live");
      const now = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
      const nowIso = IsoDateTime.make("2026-12-24T00:00:00.000Z");
      const remoteLink = {
        id: CommandId.make("link:f5"),
        anchorThreadId: callerId,
        memberIds: [callerId],
        remote: {
          role: "host" as const,
          audience: "other" as const,
          peerName: "Peer",
          peerWorking: false,
          policy: { incoming: "deliver" as const, folder: "off" as const, showModel: false },
          state: "active" as const,
        },
      };
      const callerShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(callerId),
        activeRunId: runId,
        threadLink: remoteLink,
        threadLinks: [remoteLink],
      };

      const checkLocalCopy = (localCopy: OrchestrationV2ThreadShell | null) => {
        const threads = {
          getThreadShell: (id: ThreadId) =>
            Effect.succeed(id === callerId ? callerShell : id === targetId ? localCopy : null),
          mayHaveThreadLink: () => Effect.succeed(true),
          getThreadRecords: (_id: ThreadId, fields: ReadonlyArray<string>) =>
            Effect.succeed({
              runs: fields.includes("runs")
                ? [
                    {
                      id: runId,
                      status: "running",
                      ordinal: 1,
                      providerInstanceId: callerShell.providerInstanceId,
                    },
                  ]
                : [],
              messages: fields.includes("messages")
                ? [
                    {
                      id: MessageId.make("msg:f5"),
                      threadId: callerId,
                      runId,
                      nodeId: null,
                      role: "user",
                      createdBy: "user",
                      creationSource: "web",
                      text: "Ping [Other](t3-context://v1/thread/thread_0)",
                      context: {
                        version: 1,
                        records: [
                          {
                            version: 1,
                            kind: "thread",
                            contextId: ComposerContextId.make("thread_0"),
                            label: "Other",
                            environmentId: envOther,
                            threadId: targetId,
                            title: "Other",
                            otherComputer: true,
                          },
                        ],
                      },
                      attachments: [],
                      streaming: false,
                      createdAt: now,
                      updatedAt: now,
                    },
                  ]
                : [],
            }) as never,
        };
        const scope = {
          environmentId: envHere,
          requestNamespace: `thread:${callerId}`,
          capabilities: new Set(["orchestration" as const]),
          thread: {
            threadId: callerId,
            providerInstanceId: callerShell.providerInstanceId,
            providerSessionId: "s:f5",
          },
          client: undefined,
          issuedAt: 0,
        };
        return {
          threads,
          resolve: refuseOutsideLinkedTree(threads as never, callerShell, targetId, undefined, {
            threads: threads as never,
            scope,
          }),
        };
      };

      // Deleted, moved or importing local stubs must NOT block the attached chat on envOther.
      const nonLiveCopies: ReadonlyArray<OrchestrationV2ThreadShell> = [
        { ...liveThreadShell(targetId), deletedAt: now, archivedAt: now },
        {
          ...liveThreadShell(targetId),
          archivedAt: now,
          movedTo: { environmentId: envOther, threadId: targetId, movedAt: nowIso },
        },
        {
          ...liveThreadShell(targetId),
          moveImport: { commandId: CommandId.make("imp:1"), total: 2, received: 1 },
        },
      ];
      for (const stub of nonLiveCopies) {
        const result = yield* checkLocalCopy(stub).resolve;
        expect(result).toMatchObject({ threadId: targetId, environmentId: envOther });
      }

      // A live, unmoved local copy DOES pin this computer and refuses the envOther attachment.
      const pinned = yield* checkLocalCopy(liveThreadShell(targetId)).resolve.pipe(Effect.result);
      expect(pinned._tag).toBe("Failure");
      if (pinned._tag === "Failure") {
        expect(pinned.failure.message).toBe(LINKED_SEND_DENIED);
      }

      // requireAttachedChatOpen refuses moved and importing chats.
      const modes = { runtimeMode: "full-access" as const, interactionMode: "default" as const };
      for (const closed of [
        {
          ...liveThreadShell(targetId),
          movedTo: { environmentId: envOther, threadId: targetId, movedAt: nowIso },
        },
        {
          ...liveThreadShell(targetId),
          moveImport: { commandId: CommandId.make("imp:1"), total: 2, received: 1 },
        },
      ]) {
        const res = yield* requireAttachedChatOpen(
          checkLocalCopy(closed).threads as never,
          targetId,
          modes,
        ).pipe(Effect.result);
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure.message).toBe(ATTACHED_CHAT_CLOSED);
        }
      }
      // Live, unmoved local chat passes requireAttachedChatOpen.
      const ok = yield* requireAttachedChatOpen(
        checkLocalCopy(liveThreadShell(targetId)).threads as never,
        targetId,
        modes,
      ).pipe(Effect.result);
      expect(ok._tag).toBe("Success");
    }),
);

it.effect("counts a locally linked peer that cannot be read as another person's", () =>
  Effect.gen(function* () {
    const callerId = ThreadId.make("thread:f7-caller");
    const midId = ThreadId.make("thread:f7-mid");
    const farId = ThreadId.make("thread:f7-far");
    const near = {
      id: CommandId.make("link:f7-near"),
      anchorThreadId: callerId,
      memberIds: [callerId, midId],
    };
    const far = {
      id: CommandId.make("link:f7-far"),
      anchorThreadId: midId,
      memberIds: [midId, farId],
    };
    const caller = { ...liveThreadShell(callerId), threadLink: near, threadLinks: [near] };
    const mid = { ...liveThreadShell(midId), threadLink: near, threadLinks: [near, far] };
    const farShell = { ...liveThreadShell(farId), threadLink: far, threadLinks: [far] };
    const reaches = (...shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      reachesOtherPerson(caller, (id) =>
        Effect.succeed(shells.find((shell) => shell.id === id) ?? null),
      );
    expect(yield* reaches(mid, farShell)).toBe(false);
    expect(yield* reaches(mid)).toBe(true);
  }),
);
