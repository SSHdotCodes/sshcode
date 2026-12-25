// @effect-diagnostics-next-line nodeBuiltinImport:off -- Link and held ids, frame id hashes; the transport seam has no Crypto service.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  isHelperThreadId,
  LINK_LIMITS,
  type LinkFrame,
  type LinkFileWriteArgs,
  MessageId,
  type OrchestrationV2AppThread,
  type ThreadId,
  ThreadLinkError,
  type ThreadLinkHeldMessage,
  type ThreadLinkEditsCommand,
  type ThreadLinkEditsResult,
  type ThreadLinkRemote,
  type ThreadLinkRemoteAudience,
  type ThreadLinkRemoteEndedReason,
  type ThreadRemoteLinkCommand,
  type ThreadRemoteLinkResult,
  THREAD_LINKS_LIMIT,
} from "@t3tools/contracts";
import { linkPeerTitle } from "@t3tools/provider-core/server/linkedPeerText";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { INVALID_LINK_INVITE_MESSAGE, parseLinkInviteUrl } from "../link/inviteUrl.ts";
import { peerModelLooksPrivate as guestModelLooksPrivate } from "../link/peerModelName.ts";
import { RemoteLinksSwitch } from "../link/RemoteLinksSwitch.ts";
import { resolveFolderRealPath } from "../link/LinkFiles.ts";
import type { LinkEditJournal } from "../link/LinkEditJournal.ts";
import type { LinkFileRequestInput } from "../link/LinkRuntime.ts";
import type { LinkFileResponsePayload } from "../link/LinkSocketSession.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  defaultRemotePolicy,
  isRemoteLink,
  REMOTE_LINK_APPROVED_NOTICE,
  REMOTE_LINK_PENDING_APPROVAL_MESSAGE,
  REMOTE_LINK_PENDING_NOTICE,
  remoteEndedNotice,
  remoteMessageProblem,
  remoteLinkPeer,
  remoteRefusalNotice,
  type RemoteThreadLink,
  withPeerFacts,
} from "./RemoteLinks.ts";
import { linkById, linksOf, remoteLinkFolderAccess, withThreadLinks } from "./ThreadLinks.ts";
import * as ThreadLinkFiles from "./ThreadLinkFiles.ts";

/**
 * A chat linked to a chat on another computer, in orchestration (design §6.3, §6.4, §11).
 *
 * The socket and dialing (L4) and the host's guest share (L3) sit behind `RemoteLinkTransport`:
 * this service sends frames through it, and the transport calls `received`, `requested`,
 * `approved`, `connection` and `ended` as frames and socket events arrive. Link state lives on
 * the thread (`ThreadLink.remote`); held messages, dedupe ids and rate counters live in the
 * transport's per-link state (`link-remote.json`, owned by L4).
 */

export type RemoteLinkOutgoingFrame = Extract<LinkFrame, { t: "msg" | "facts" }>;

/** This side's answer to one incoming `msg`; the socket sends it as `ack` or `refused`. */
export type RemoteLinkAnswer =
  | "delivered"
  | "held"
  | { readonly refused: "rate" | "size" | "busy" | "ended" };
type FactsFrame = Extract<LinkFrame, { t: "facts" }>;

/** Per-link local state the transport persists; this service is its only writer. */
export interface RemoteLinkLocalState {
  /** Peer message ids already answered, newest last, with the answer to repeat. */
  readonly seen: ReadonlyArray<{ readonly id: string; readonly status: "delivered" | "held" }>;
  /** Times (ms) of accepted incoming messages within the last day. */
  readonly received: ReadonlyArray<number>;
  readonly nextMessage: number;
  /** The frame or held id `nextMessage` was given to, while its delivery is not known to be done. */
  readonly delivering?: string;
  readonly factsRev: number;
  readonly held: ReadonlyArray<ThreadLinkHeldMessage>;
}

const emptyState: RemoteLinkLocalState = {
  seen: [],
  received: [],
  nextMessage: 0,
  factsRev: 0,
  held: [],
};

type RedeemedInvite = (input: {
  readonly linkId: CommandId;
  readonly threadId: ThreadId;
  readonly facts: FactsFrame;
}) => Effect.Effect<{ readonly origin: string; readonly matchCode?: string }, ThreadLinkError>;

export interface RemoteLinkTransportShape {
  /** L3: a single-use 24-hour invite on this computer's guest address. */
  readonly createInvite: (input: {
    readonly linkId: CommandId;
    readonly threadId: ThreadId;
    readonly audience: ThreadLinkRemoteAudience;
  }) => Effect.Effect<
    { readonly inviteUrl: string; readonly inviteExpiresAt: string; readonly shareId: string },
    ThreadLinkError
  >;
  readonly revokeInvite: (input: {
    readonly linkId: CommandId;
  }) => Effect.Effect<void, ThreadLinkError>;
  readonly approve: (input: { readonly linkId: CommandId }) => Effect.Effect<void, ThreadLinkError>;
  readonly decline: (input: { readonly linkId: CommandId }) => Effect.Effect<void, ThreadLinkError>;
  /**
   * L4: check and redeem, which waits for the other computer. The answered function stores the
   * link and starts dialing; `facts` goes out right after `hello`.
   */
  readonly pasteInvite: (inviteUrl: string) => Effect.Effect<RedeemedInvite, ThreadLinkError>;
  /** L4: onto the socket, or into the link's outbox while it is down. */
  readonly send: (input: {
    readonly linkId: CommandId;
    readonly frame: RemoteLinkOutgoingFrame;
  }) => Effect.Effect<"sent" | "queued", ThreadLinkError>;
  /** L4/L7a: one file request over the open socket; never queued while offline. */
  readonly sendFileRequest?: (input: {
    readonly linkId: CommandId;
    readonly request: LinkFileRequestInput;
  }) => Effect.Effect<LinkFileResponsePayload>;
  /** Both: `unlink` frame (sent or queued), credential and share revoked, queues dropped. */
  readonly end: (input: {
    readonly linkId: CommandId;
    readonly reason: "unlinked" | "encryption";
  }) => Effect.Effect<void>;
  /** This computer's own end-to-end encryption require state. */
  readonly requireState: Effect.Effect<"on" | "off" | "locked">;
  /** Fails when `link-remote.json` cannot be read or written; callers then change nothing. */
  readonly loadState: (
    linkId: CommandId,
  ) => Effect.Effect<RemoteLinkLocalState | undefined, ThreadLinkError>;
  readonly saveState: (
    linkId: CommandId,
    state: RemoteLinkLocalState | undefined,
  ) => Effect.Effect<void, ThreadLinkError>;
}

export class RemoteLinkTransport extends Context.Service<
  RemoteLinkTransport,
  RemoteLinkTransportShape
>()("t3/orchestration-v2/RemoteLinkService/RemoteLinkTransport") {}

export interface RemoteLinkServiceShape {
  /**
   * `caller`: the client session making the call; a retried reply answers only that session.
   * `allowEnableRemoteLinks` may be set ONLY by the server's authenticated owner RPC transport
   * after checking owner admin scopes (`access:write` + `settings:write`), never by a guest,
   * peer, or relay request.
   */
  readonly command: (
    input: ThreadRemoteLinkCommand,
    caller?: {
      readonly sessionId: string;
      readonly allowEnableRemoteLinks?: boolean;
    },
  ) => Effect.Effect<ThreadRemoteLinkResult, ThreadLinkError>;
  /** `t3_thread_send link:<uuid>`: text only, from the chat that holds the link. */
  readonly send: (input: {
    readonly threadId: ThreadId;
    readonly linkId: CommandId;
    readonly text: string;
    /** Stable per send, so a retried call reuses the frame id the peer dedupes on. */
    readonly key: string;
  }) => Effect.Effect<
    {
      readonly delivery: "sent" | "queued";
      readonly frameId: string;
      /** Queued because the other computer is away, not because it takes no more for now. */
      readonly offline: boolean;
    },
    ThreadLinkError
  >;
  /** One decoded frame from the peer; a `msg` gets its answer back, every other frame none. */
  readonly received: (
    linkId: CommandId,
    frame: LinkFrame,
  ) => Effect.Effect<RemoteLinkAnswer | undefined>;
  /** Queued messages to the peer were dropped (7 days old). */
  readonly outboxDropped: (
    linkId: CommandId,
    count: number,
    reason: "expired",
  ) => Effect.Effect<void>;
  /** Host: the other computer redeemed the invite; waiting for approval. */
  readonly requested: (input: {
    readonly linkId: CommandId;
    readonly matchCode: string;
  }) => Effect.Effect<void>;
  /** Dialer: the host approved. */
  readonly approved: (linkId: CommandId) => Effect.Effect<void>;
  readonly connection: (linkId: CommandId, online: boolean) => Effect.Effect<void>;
  /** The link ended from outside this service (401, decline, 30 days silent). */
  readonly ended: (
    linkId: CommandId,
    reason: ThreadLinkRemoteEndedReason,
    /** A row other than the reason's own, e.g. the other build being too old. */
    notice?: string,
  ) => Effect.Effect<void>;
  /** Ends every remote link when this computer requires end-to-end encryption. */
  readonly enforceRequire: Effect.Effect<boolean>;
  /** L7a: `t3_link_files` against a remote peer's shared folder. */
  readonly readFiles: (input: {
    readonly threadId: ThreadId;
    readonly linkId: CommandId;
    readonly request: LinkFileRequestInput;
  }) => Effect.Effect<
    { readonly peerName: string; readonly response: LinkFileResponsePayload },
    ThreadLinkError
  >;
  /** L7a answering side: stored real folder when link is active, owned here, and policy is `read`. */
  readonly resolveSharedFolder: (
    linkId: CommandId,
  ) => Effect.Effect<{ readonly folder: string } | undefined>;
  readonly writeSharedFolder: (
    linkId: CommandId,
    args: LinkFileWriteArgs,
  ) => Effect.Effect<LinkFileResponsePayload>;
  readonly edits: (
    input: ThreadLinkEditsCommand,
  ) => Effect.Effect<ThreadLinkEditsResult, ThreadLinkError>;
}

export class RemoteLinkService extends Context.Service<RemoteLinkService, RemoteLinkServiceShape>()(
  "t3/orchestration-v2/RemoteLinkService",
) {}

const changed = new ThreadLinkError({ message: "This link has changed." });
/** Retried create and paste replies: at most this many, for at most this long (H5). */
const REPLY_CACHE_ENTRIES = 64;
const REPLY_CACHE_MS = 10 * 60 * 1000;
/** A socket that is back sooner was no absence: the chat never says "offline" for it. */
const OFFLINE_AFTER_MS = 5_000;

export interface RemoteLinkServiceOptions {
  readonly journal?: LinkEditJournal;
  /** Model ids and names a peer may see (`guestModelNames`); anything else is not shared. */
  readonly modelNames?: Effect.Effect<ReadonlyMap<string, string>>;
  /** A fixed redactor for the name, folder label and model name. */
  readonly redact?: (text: string) => string;
  /** The owner build's share redactor, read again for every `facts` (wins over `redact`). */
  readonly redactor?: Effect.Effect<(text: string) => string>;
  /**
   * The owner's switch (server setting `remoteLinks`); off answers every action `unavailable` and
   * the runtime's callbacks change nothing. Absent: the `RemoteLinksSwitch` service, and without
   * that off.
   */
  readonly enabled?: Effect.Effect<boolean>;
  /** Owner-only callback to persist `remoteLinks: true` when pasting an invite while off. */
  readonly enableRemoteLinks?: Effect.Effect<void, ThreadLinkError>;
  /** Owner-only rollback to persist `remoteLinks: false` if one-step paste fails to redeem. */
  readonly disableRemoteLinks?: Effect.Effect<void, ThreadLinkError>;
  /** How long a link's socket may be down before the chat shows it offline. */
  readonly offlineAfterMs?: number;
}

export const makeRemoteLinkService = (options: RemoteLinkServiceOptions) =>
  Effect.gen(function* () {
    const transport = yield* RemoteLinkTransport;
    const sink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const redactor = options.redactor ?? Effect.succeed(options.redact ?? ((text: string) => text));
    const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const scope = yield* Scope.Scope;
    const contextSwitch = yield* Effect.serviceOption(RemoteLinksSwitch);
    const switchedOn =
      options.enabled ??
      (Option.isSome(contextSwitch) ? contextSwitch.value.enabled : Effect.succeed(false));
    const linkFiles = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadLinkFiles.ThreadLinkFiles),
    );
    const requireBlocks = Effect.map(transport.requireState, (state) => state !== "off");
    const refreshFileAvailability = Effect.gen(function* () {
      if (linkFiles === undefined || transport.sendFileRequest === undefined) return;
      yield* linkFiles.setRemoteAvailable((yield* switchedOn) && !(yield* requireBlocks));
    });
    const projectStore = Option.getOrUndefined(projects);
    const projectService = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectService.ProjectService),
    );
    const lock = yield* Semaphore.make(1);
    const serial = <A, E>(effect: Effect.Effect<A, E>) => lock.withPermits(1)(effect);
    // One paste at a time, so a retried one finds the first one's answer.
    const pasting = yield* Semaphore.make(1);

    const resolveApprovalWorkspace = (thread: OrchestrationV2AppThread) =>
      Effect.gen(function* () {
        let candidate = thread.worktreePath;
        if (candidate === null) {
          if (projectStore !== undefined) {
            const project = yield* projectStore
              .get(thread.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            candidate = Option.isSome(project) ? project.value.workspaceRoot : null;
          } else if (projectService !== undefined) {
            const project = yield* projectService
              .getById(thread.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            candidate = Option.isSome(project) ? project.value.workspaceRoot : null;
          }
        }
        return yield* resolveFolderRealPath(thread.id, candidate);
      });

    // Which chat holds each remote link, and which links each chat holds, kept from the stream
    // alone: a change made here ahead of it would hide a removal the stream still brings, or
    // make a new link look removed to an older event.
    const chatOfLink = new Map<string, ThreadId>();
    const linksOfChat = new Map<ThreadId, Set<string>>();
    // Links this service removed itself (revoke, decline): the transport already knows.
    const closedHere = new Set<string>();
    // Message ids this side sent on each link and has no `ack`/`refused` for yet (in memory: after
    // a restart the peer's answers to older messages write no row, nothing else changes).
    const unsettled = new Map<string, Set<string>>();
    const remember = (thread: OrchestrationV2AppThread) => {
      const current = new Set(
        linksOf(thread)
          .filter((link) => isRemoteLink(link))
          .map((link) => link.id as string),
      );
      const previous = linksOfChat.get(thread.id) ?? new Set<string>();
      for (const id of current) chatOfLink.set(id, thread.id);
      if (current.size === 0) linksOfChat.delete(thread.id);
      else linksOfChat.set(thread.id, current);
      return [...previous].filter((id) => !current.has(id));
    };

    for (const row of yield* sink.remoteLinkThreads) {
      chatOfLink.set(row.linkId, row.threadId);
      linksOfChat.set(row.threadId, (linksOfChat.get(row.threadId) ?? new Set()).add(row.linkId));
    }

    const readThread = sink.readLinkThread;

    const loadState = (linkId: CommandId) =>
      Effect.map(transport.loadState(linkId), (state) => state ?? emptyState);

    /** Applies `update` to `linkId`'s record on its chat; `null` removes the link. */
    const changeLink = (
      key: string,
      linkId: CommandId,
      update: (
        link: RemoteThreadLink,
        thread: OrchestrationV2AppThread,
        now: DateTime.Utc,
      ) =>
        | {
            readonly link: RemoteThreadLink | null;
            readonly notices?: ReadonlyArray<string>;
            readonly cancelQueued?: true;
          }
        | undefined,
    ) =>
      Effect.gen(function* () {
        const threadId = chatOfLink.get(linkId);
        if (threadId === undefined) return yield* changed;
        const thread = yield* sink.changeRemoteLink({
          key,
          threadId,
          change: (stored, now) => {
            const link = linkById(stored, linkId);
            if (!isRemoteLink(link)) return Effect.fail(changed);
            const result = update(link, stored, now);
            if (result === undefined) return Effect.succeed(undefined);
            const links = linksOf(stored).flatMap((entry) =>
              entry.id !== linkId ? [entry] : result.link === null ? [] : [result.link],
            );
            return Effect.succeed({
              thread: withThreadLinks(stored, links),
              ...(result.notices === undefined ? {} : { notices: result.notices }),
              ...(result.cancelQueued === true ? { cancelQueuedOf: linkId } : {}),
            });
          },
        });
        return thread;
      });

    const withRemote = (link: RemoteThreadLink, remote: Partial<ThreadLinkRemote>) =>
      ({ ...link, remote: { ...link.remote, ...remote } }) as RemoteThreadLink;
    const without = (link: RemoteThreadLink, ...keys: ReadonlyArray<keyof ThreadLinkRemote>) => {
      const remote: Record<string, unknown> = { ...link.remote };
      for (const key of keys) delete remote[key];
      return { ...link, remote: remote as ThreadLinkRemote } as RemoteThreadLink;
    };

    const nextKey = (linkId: CommandId, what: string) =>
      `remote:${linkId}:${what}:${NodeCrypto.randomUUID()}`;

    const ownFacts = (thread: OrchestrationV2AppThread, link: RemoteThreadLink, rev: number) =>
      Effect.gen(function* () {
        const names = options.modelNames === undefined ? new Map() : yield* options.modelNames;
        const redact = yield* redactor;
        const model = thread.modelSelection.model;
        const listed =
          link.remote.policy.showModel && !guestModelLooksPrivate(model)
            ? names.get(model.trim().toLowerCase())
            : undefined;
        // The shown name too must not read like a private endpoint or hold a redacted term.
        const modelName =
          listed !== undefined && !guestModelLooksPrivate(listed) && redact(listed) === listed
            ? listed
            : undefined;
        const { runs } = yield* orchestrator
          .getThreadRecords(thread.id, ["runs"], { activeRunsOnly: true })
          .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
        // The chat's folder: its worktree, else its project's checkout (§8.2).
        const directory =
          thread.worktreePath ??
          (projects._tag === "Some"
            ? Option.getOrUndefined(
                yield* projects.value
                  .get(thread.projectId)
                  .pipe(Effect.orElseSucceed(() => Option.none())),
              )?.workspaceRoot
            : undefined);
        // Redacted before clipping, so a private term across the clip is still found.
        const folder =
          link.remote.policy.folder === "read" && directory !== null && directory !== undefined
            ? {
                label: linkPeerTitle(redact(directory.split(/[\\/]/u).findLast(Boolean) ?? "")),
                access: link.remote.policy.folderWrite === true ? "write" : "read",
              }
            : undefined;
        return {
          t: "facts",
          rev,
          name: linkPeerTitle(redact(thread.title)),
          ...(modelName === undefined ? {} : { model: modelName }),
          working: runs.some((run) => run.status === "running"),
          ...(folder === undefined ? {} : { folder }),
        } satisfies FactsFrame as FactsFrame;
      });

    // The peer drops `facts` closer than 2 s apart (§10), so each link's facts are paced, and
    // facts equal to the last ones sent are not sent again.
    const factsGapMs = LINK_LIMITS.factsIntervalMs + 250;
    // Links whose socket is down, and since when.
    const awaySince = new Map<string, DateTime.Utc>();
    const offlineAfterMs = options.offlineAfterMs ?? OFFLINE_AFTER_MS;
    const factsPace = new Map<
      string,
      { at: number; due: boolean; last?: string; working?: boolean }
    >();
    const sendFactsNow = (linkId: CommandId) =>
      Effect.gen(function* () {
        // A pacing timer set while on may fire after links were switched off.
        if (!(yield* switchedOn)) return;
        const threadId = chatOfLink.get(linkId);
        const thread = threadId === undefined ? undefined : yield* readThread(threadId);
        const link = linkById(thread, linkId);
        if (thread === undefined || !isRemoteLink(link) || link.remote.state !== "active") return;
        const { rev: _rev, ...content } = yield* ownFacts(thread, link, 0);
        const key = [
          content.name,
          content.model ?? "",
          content.working,
          content.folder?.label ?? "",
          content.folder?.access ?? "",
        ].join("\n");
        const pace = factsPace.get(linkId);
        if (pace?.last === key) return;
        const state = yield* loadState(linkId);
        const rev = state.factsRev + 1;
        yield* transport.saveState(linkId, { ...state, factsRev: rev });
        factsPace.set(linkId, {
          at: yield* Clock.currentTimeMillis,
          due: false,
          ...(pace?.last === undefined ? {} : { last: pace.last }),
          working: content.working,
        });
        // Remembered as sent only once it was: a failed send is not a reason to skip the next (M3).
        const sent = yield* transport
          .send({ linkId, frame: { ...content, rev } })
          .pipe(Effect.exit);
        if (sent._tag === "Success") {
          const current = factsPace.get(linkId);
          if (current !== undefined) current.last = key;
        }
      }).pipe(Effect.ignore);
    /** This side's facts, on approval, reconnect, every policy change and run start or stop. */
    const sendFacts = (linkId: CommandId): Effect.Effect<void> =>
      Effect.gen(function* () {
        const pace = factsPace.get(linkId);
        const wait =
          pace === undefined ? 0 : pace.at + factsGapMs - (yield* Clock.currentTimeMillis);
        if (wait <= 0) return yield* sendFactsNow(linkId);
        if (pace === undefined || pace.due) return;
        pace.due = true;
        yield* Effect.sleep(wait).pipe(
          Effect.andThen(
            serial(
              Effect.suspend(() => {
                const current = factsPace.get(linkId);
                if (current !== undefined) current.due = false;
                return sendFactsNow(linkId);
              }),
            ),
          ),
          Effect.ignore,
          Effect.forkIn(scope),
        );
      });
    /** The dialer's first facts went out with `hello`. */
    const factsSentWithHello = (linkId: CommandId) =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        factsPace.set(linkId, { at, due: false });
      });

    // Retried create and paste replies (H5); see `cachedReply`.
    const madeBy = new Map<
      string,
      {
        readonly action: "create-invite" | "paste-invite";
        readonly threadId: ThreadId;
        readonly caller: string | undefined;
        readonly at: number;
        readonly result: ThreadRemoteLinkResult;
      }
    >();
    const dropCachedReplies = (linkId: CommandId) => {
      for (const [key, entry] of madeBy) if (entry.result.linkId === linkId) madeBy.delete(key);
    };

    const endLink = (linkId: CommandId, reason: ThreadLinkRemoteEndedReason, notice?: string) =>
      Effect.gen(function* () {
        yield* changeLink(nextKey(linkId, `ended-${reason}`), linkId, (link) =>
          link.remote.state === "ended"
            ? undefined
            : {
                link: withRemote(
                  without(link, "matchCode", "offlineSince", "heldCount", "inviteExpiresAt"),
                  { state: "ended", endedReason: reason },
                ),
                notices: [notice ?? remoteEndedNotice(link.remote.peerName, reason)],
                cancelQueued: true,
              },
        ).pipe(Effect.ignore);
        // Held messages and ids go with the link, and so does what this service kept for it (L2).
        yield* transport.saveState(linkId, undefined).pipe(Effect.ignore);
        forgetLink(linkId);
      });
    const forgetLink = (linkId: string) => {
      awaySince.delete(linkId);
      unsettled.delete(linkId);
      factsPace.delete(linkId);
      dropCachedReplies(CommandId.make(linkId));
    };

    const enforceRequire = Effect.gen(function* () {
      if (!(yield* requireBlocks)) return false;
      for (const [linkId, threadId] of chatOfLink) {
        const thread = yield* readThread(threadId);
        const link = linkById(thread, linkId);
        if (!isRemoteLink(link) || link.remote.state === "ended") continue;
        yield* transport.end({ linkId: link.id, reason: "encryption" });
        yield* endLink(link.id, "encryption");
      }
      return true;
    });

    const encryptionRequired = new ThreadLinkError({
      message: "This computer requires end-to-end encryption, so links to other computers are off.",
      reason: "encryption-required",
    });

    /** A chat that may hold one more link. */
    /** `own`: a link of this very call already on the chat (a retry), not counted twice. */
    const linkableThread = (threadId: ThreadId, own?: CommandId) =>
      Effect.gen(function* () {
        const thread = yield* readThread(threadId);
        if (
          thread === undefined ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          isHelperThreadId(thread.id) ||
          thread.lineage.relationshipToParent === "subagent"
        )
          return yield* new ThreadLinkError({ message: "This chat is unavailable." });
        const shell = yield* orchestrator
          .getThreadShell(thread.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell?.comparison != null)
          return yield* new ThreadLinkError({ message: "Comparison chats cannot be linked." });
        if (linksOf(thread).filter((link) => link.id !== own).length >= THREAD_LINKS_LIMIT)
          return yield* linkLimit;
        return thread;
      });
    const linkLimit = new ThreadLinkError({
      message: `A chat can have up to ${THREAD_LINKS_LIMIT} links.`,
      reason: "link-limit",
    });

    const addLink = (
      key: string,
      threadId: ThreadId,
      link: RemoteThreadLink,
      notices?: ReadonlyArray<string>,
    ) =>
      Effect.gen(function* () {
        chatOfLink.set(link.id, threadId);
        const thread = yield* sink.changeRemoteLink({
          key,
          threadId,
          change: (stored) =>
            linksOf(stored).length >= THREAD_LINKS_LIMIT
              ? Effect.fail(linkLimit)
              : Effect.succeed({
                  thread: withThreadLinks(stored, [...linksOf(stored), link]),
                  ...(notices === undefined ? {} : { notices }),
                }),
        });
        // The command id was used before: the chat kept the first link, not this one.
        if (linkById(thread ?? (yield* readThread(threadId)), link.id) === undefined)
          return yield* changed;
      }).pipe(Effect.tapError(() => Effect.sync(() => chatOfLink.delete(link.id))));

    const newLink = (threadId: ThreadId, remote: ThreadLinkRemote): RemoteThreadLink => ({
      id: CommandId.make(NodeCrypto.randomUUID()),
      anchorThreadId: threadId,
      memberIds: [threadId],
      workspace: { ownerThreadId: null, directory: null },
      waking: "unlimited",
      remote,
    });

    const heldOf = (state: RemoteLinkLocalState) =>
      state.held.length === 0 ? undefined : state.held.length;
    const setHeldCount = (linkId: CommandId, count: number | undefined) =>
      changeLink(nextKey(linkId, "held"), linkId, (link) =>
        link.remote.heldCount === count
          ? undefined
          : {
              link:
                count === undefined
                  ? without(link, "heldCount")
                  : withRemote(link, { heldCount: count }),
            },
      );

    /**
     * Dispatches one peer message into its chat as the linked chat's agent, never the user. A
     * message that comes again after a crash (`key` is its frame or held id) keeps its number, so
     * the orchestrator knows it: the chat gets it once.
     */
    const dispatchIncoming = (link: RemoteThreadLink, text: string, key: string) =>
      Effect.gen(function* () {
        const threadId = chatOfLink.get(link.id);
        if (threadId === undefined) return yield* changed;
        const state = yield* loadState(link.id);
        const n = state.delivering === key ? state.nextMessage : state.nextMessage + 1;
        yield* transport.saveState(link.id, { ...state, nextMessage: n, delivering: key });
        const id = `link-msg:${link.id}:${n}`;
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            threadId,
            text,
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
            // The orchestrator takes provenance from the stored link record again.
            linkedPeer: remoteLinkPeer(link),
          })
          .pipe(
            // A refused command stays refused under its id: the next try gets a new number.
            Effect.tapError(() =>
              loadState(link.id).pipe(
                Effect.flatMap(({ delivering: _refused, ...rest }) =>
                  transport.saveState(link.id, rest),
                ),
                Effect.ignore,
              ),
            ),
            Effect.mapError(() => changed),
          );
      });

    const receiveMessage = (link: RemoteThreadLink, frame: Extract<LinkFrame, { t: "msg" }>) =>
      Effect.gen(function* () {
        const linkId = link.id;
        const refuse = (reason: "rate" | "size" | "busy" | "ended"): RemoteLinkAnswer => ({
          refused: reason,
        });
        if (link.remote.state !== "active") return refuse("ended");
        if (remoteMessageProblem(frame.text) !== undefined) return refuse("size");
        const state = yield* loadState(linkId);
        const repeat = state.seen.find((entry) => entry.id === frame.id);
        if (repeat !== undefined) return repeat.status;
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const received = state.received.filter((at) => at > nowMs - 86_400_000);
        const recent = received.filter((at) => at > nowMs - LINK_LIMITS.messageWindowMs);
        if (
          recent.length >= LINK_LIMITS.messagesPerWindow ||
          received.length >= LINK_LIMITS.messagesPerDay
        )
          return refuse("rate");
        const seen = (status: "held") =>
          [...state.seen, { id: frame.id, status }].slice(-LINK_LIMITS.messageDedupeIds);
        if (link.remote.policy.incoming === "hold") {
          // Killed after this one was saved and before the link remembered it: held once.
          if (state.held.some((entry) => entry.heldId === frame.id)) return "held" as const;
          const bytes = state.held.reduce((sum, entry) => sum + Buffer.byteLength(entry.text), 0);
          if (
            state.held.length >= LINK_LIMITS.heldMessages ||
            bytes + Buffer.byteLength(frame.text) > LINK_LIMITS.heldMessageBytes
          )
            return refuse("busy");
          const held = [
            ...state.held,
            {
              heldId: frame.id,
              text: frame.text,
              receivedAt: DateTime.formatIso(now),
            },
          ];
          yield* transport.saveState(linkId, {
            ...state,
            held,
            seen: seen("held"),
            received: [...received, nowMs],
          });
          yield* setHeldCount(linkId, held.length).pipe(Effect.ignore);
          return "held" as const;
        }
        const delivered = yield* Effect.exit(dispatchIncoming(link, frame.text, frame.id));
        if (delivered._tag === "Failure") {
          // Only a link that is gone answers `ended`, which ends it for good on the sender; a
          // failed save or dispatch on a live link is `busy`, and the sender retries (M2).
          const threadId = chatOfLink.get(linkId);
          if (threadId === undefined) return refuse("ended");
          const thread = yield* readThread(threadId);
          if (thread === undefined) return refuse("busy");
          const current = linkById(thread, linkId);
          return isRemoteLink(current) && current.remote.state === "active"
            ? refuse("busy")
            : refuse("ended");
        }
        // Only a delivered message is remembered as delivered; the dispatch moved the counter.
        const after = yield* loadState(linkId);
        yield* transport.saveState(linkId, {
          ...after,
          seen: [...after.seen, { id: frame.id, status: "delivered" as const }].slice(
            -LINK_LIMITS.messageDedupeIds,
          ),
          received: [...received, nowMs],
        });
        return "delivered" as const;
      }).pipe(
        // `link-remote.json` could not be read or written: nothing is acknowledged.
        Effect.catchTags({ ThreadLinkError: () => Effect.succeed({ refused: "busy" as const }) }),
      );

    const received: RemoteLinkServiceShape["received"] = (linkId, frame) =>
      serial(
        Effect.gen(function* () {
          const ended: RemoteLinkAnswer | undefined =
            frame.t === "msg" ? { refused: "ended" } : undefined;
          // Links switched off: nothing from another computer is taken in (L2).
          if (!(yield* switchedOn)) return ended;
          if (yield* enforceRequire) return ended;
          const threadId = chatOfLink.get(linkId);
          const thread = threadId === undefined ? undefined : yield* readThread(threadId);
          // The link's chat can't be read right now: `ended` would end the link for good.
          if (threadId !== undefined && thread === undefined && ended !== undefined)
            return { refused: "busy" };
          const link = linkById(thread, linkId);
          if (!isRemoteLink(link) || link.remote.state === "ended") return ended;
          switch (frame.t) {
            case "facts":
              yield* changeLink(nextKey(linkId, "facts"), linkId, (current) => {
                const next = withPeerFacts(current.remote, frame);
                return next === undefined ? undefined : { link: { ...current, remote: next } };
              }).pipe(Effect.ignore);
              return;
            case "msg":
              return yield* receiveMessage(link, frame);
            case "ack":
            case "refused":
              // Only an answer to a message this side sent on this link and still awaits; a
              // forged or repeated one, or any answer while pending, writes nothing (§10 H4).
              if (
                link.remote.state !== "active" ||
                frame.id === undefined ||
                unsettled.get(linkId)?.has(frame.id) !== true
              )
                return;
              if (frame.t === "ack" && frame.status === "queued") return;
              // Still in the outbox: it goes out again, and its real answer comes then.
              if (frame.t === "refused" && (frame.reason === "rate" || frame.reason === "busy"))
                break;
              unsettled.get(linkId)?.delete(frame.id);
              break;
            default:
              break;
          }
          switch (frame.t) {
            case "ack":
              if (frame.status === "held")
                yield* changeLink(nextKey(linkId, "ack"), linkId, (current) => ({
                  link: current,
                  notices: [
                    `“${linkPeerTitle(current.remote.peerName)}” holds your message for review`,
                  ],
                })).pipe(Effect.ignore);
              return;
            case "refused":
              if (frame.reason === "ended") {
                yield* endLink(linkId, "peer-unlinked");
                return;
              }
              yield* changeLink(nextKey(linkId, "refused"), linkId, (current) => ({
                link: current,
                notices: [remoteRefusalNotice(current.remote.peerName, frame.reason)],
              })).pipe(Effect.ignore);
              return;
            case "unlink":
              yield* endLink(
                linkId,
                frame.reason === "encryption" ? "peer-encryption" : "peer-unlinked",
              );
              return;
            default:
              // hello, welcome, approved, ping, pong and file frames belong to L4 and L7a.
              return;
          }
        }),
      );

    /**
     * A retried create or paste answers what the first one did, without a second share or dial,
     * but only to the same call: command id, action, chat and calling session all match, and the
     * caller passes the same checks a fresh call would. A cached invite whose link is no longer
     * an unexpired invite (revoked, used, ended) is dropped, never answered (H5).
     */
    const cachedReply = (input: ThreadRemoteLinkCommand, caller: string | undefined) =>
      Effect.gen(function* () {
        if (input.action !== "create-invite" && input.action !== "paste-invite") return undefined;
        const entry = madeBy.get(input.commandId);
        if (entry === undefined) return undefined;
        const now = yield* Clock.currentTimeMillis;
        if (
          entry.action !== input.action ||
          entry.threadId !== input.threadId ||
          entry.caller !== caller
        )
          return undefined;
        if (now - entry.at >= REPLY_CACHE_MS) {
          madeBy.delete(input.commandId);
          return undefined;
        }
        yield* linkableThread(input.threadId, entry.result.linkId);
        const linkId = entry.result.linkId;
        const link =
          linkId === undefined
            ? undefined
            : yield* ownLink(input.threadId, linkId).pipe(Effect.orElseSucceed(() => undefined));
        const live =
          link !== undefined &&
          (entry.action === "paste-invite"
            ? link.remote.state !== "ended"
            : link.remote.state === "invited" &&
              (link.remote.inviteExpiresAt === undefined ||
                Date.parse(link.remote.inviteExpiresAt) > now));
        if (!live) {
          madeBy.delete(input.commandId);
          return undefined;
        }
        return entry.result;
      });
    const command: RemoteLinkServiceShape["command"] = (input, caller) =>
      input.action === "paste-invite"
        ? pasting.withPermits(1)(
            Effect.flatMap(redeemFirst(input, caller), (redeemed) =>
              commandSerial(input, caller, redeemed),
            ),
          )
        : commandSerial(input, caller);
    /**
     * Redeems a pasted invite before the paste takes its turn: the other computer may answer
     * slowly or never, and every other link would wait for it. Nothing to redeem yet when the
     * paste still has to turn links on; there are no other links then.
     */
    const redeemFirst = (
      input: Extract<ThreadRemoteLinkCommand, { action: "paste-invite" }>,
      caller: Parameters<RemoteLinkServiceShape["command"]>[1],
    ) =>
      serial(
        Effect.gen(function* () {
          if (!(yield* switchedOn)) return false;
          if (yield* enforceRequire) return yield* encryptionRequired;
          if ((yield* cachedReply(input, caller?.sessionId)) !== undefined) return false;
          yield* linkableThread(input.threadId);
          return true;
        }),
      ).pipe(
        Effect.flatMap((redeem) =>
          redeem ? transport.pasteInvite(input.inviteUrl) : Effect.succeed(undefined),
        ),
      );
    const commandSerial = (
      input: ThreadRemoteLinkCommand,
      caller: Parameters<RemoteLinkServiceShape["command"]>[1],
      redeemed?: RedeemedInvite,
    ) =>
      serial(
        Effect.gen(function* () {
          let turnedOnForPaste = false;
          if (!(yield* switchedOn)) {
            const canTurnOn =
              input.action === "paste-invite" &&
              // Switched off while the invite was redeemed: it stays off.
              redeemed === undefined &&
              input.enableRemoteLinks === true &&
              caller?.allowEnableRemoteLinks === true &&
              options.enableRemoteLinks !== undefined;
            if (!canTurnOn) return yield* unavailable;
            if (yield* enforceRequire) return yield* encryptionRequired;
            // Validate invite syntax and target chat BEFORE flipping the server switch on.
            if (parseLinkInviteUrl(input.inviteUrl) === undefined)
              return yield* new ThreadLinkError({
                message: INVALID_LINK_INVITE_MESSAGE,
                reason: "invite-invalid",
              });
            yield* linkableThread(input.threadId);
            yield* options.enableRemoteLinks;
            turnedOnForPaste = true;
          }
          const rollbackIfTurnedOn =
            turnedOnForPaste && options.disableRemoteLinks !== undefined
              ? options.disableRemoteLinks.pipe(Effect.ignore)
              : Effect.void;
          return yield* Effect.gen(function* () {
            if (turnedOnForPaste) {
              yield* refreshFileAvailability;
              if (!(yield* switchedOn)) return yield* unavailable;
            }
            if (yield* enforceRequire) return yield* encryptionRequired;
            const earlier = yield* cachedReply(input, caller?.sessionId);
            if (earlier !== undefined) return earlier;
            const result = yield* commandOnce(input, redeemed);
            if (input.action === "create-invite" || input.action === "paste-invite") {
              const now = yield* Clock.currentTimeMillis;
              madeBy.delete(input.commandId);
              madeBy.set(input.commandId, {
                action: input.action,
                threadId: input.threadId,
                caller: caller?.sessionId,
                at: now,
                result,
              });
              // Oldest first: a Map iterates in insertion order.
              for (const key of madeBy.keys()) {
                if (madeBy.size <= REPLY_CACHE_ENTRIES) break;
                madeBy.delete(key);
              }
            }
            return result;
          }).pipe(
            Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : rollbackIfTurnedOn)),
          );
        }),
      );
    const commandOnce = (input: ThreadRemoteLinkCommand, redeemed?: RedeemedInvite) =>
      Effect.gen(function* () {
        {
          switch (input.action) {
            case "create-invite": {
              const thread = yield* linkableThread(input.threadId);
              const draft = newLink(thread.id, {
                role: "host",
                audience: input.audience,
                peerName: "",
                peerWorking: false,
                policy: defaultRemotePolicy(input.audience, input.folderWrite),
                state: "invited",
              });
              const invite = yield* transport.createInvite({
                linkId: draft.id,
                threadId: thread.id,
                audience: input.audience,
              });
              // The host's socket runtime and guest share know the link by its share id.
              const link = withRemote(
                { ...draft, id: CommandId.make(invite.shareId) },
                { inviteExpiresAt: invite.inviteExpiresAt, shareId: invite.shareId },
              );
              yield* addLink(input.commandId, thread.id, link).pipe(
                Effect.tapError(() =>
                  transport.revokeInvite({ linkId: link.id }).pipe(Effect.ignore),
                ),
              );
              return {
                linkId: link.id,
                inviteUrl: invite.inviteUrl,
                inviteExpiresAt: invite.inviteExpiresAt,
              };
            }
            case "paste-invite": {
              const thread = yield* linkableThread(input.threadId);
              const draft = newLink(thread.id, {
                role: "dialer",
                audience: input.audience,
                peerName: "",
                peerWorking: false,
                policy: defaultRemotePolicy(input.audience, input.folderWrite),
                state: "active",
              });
              const facts = yield* ownFacts(thread, draft, 1);
              const accept = redeemed ?? (yield* transport.pasteInvite(input.inviteUrl));
              const dialed = yield* accept({ linkId: draft.id, threadId: thread.id, facts });
              const link = withRemote(draft, {
                state: "pending",
                origin: dialed.origin,
                ...(dialed.matchCode === undefined ? {} : { matchCode: dialed.matchCode }),
              });
              yield* transport.saveState(link.id, { ...emptyState, factsRev: 1 }).pipe(
                Effect.andThen(factsSentWithHello(link.id)),
                Effect.andThen(
                  addLink(input.commandId, thread.id, link, [REMOTE_LINK_PENDING_NOTICE]),
                ),
                Effect.tapError(() => transport.end({ linkId: link.id, reason: "unlinked" })),
              );
              return {
                linkId: link.id,
                ...(dialed.matchCode === undefined ? {} : { matchCode: dialed.matchCode }),
              };
            }
            case "revoke-invite":
            case "decline": {
              const link = yield* ownLink(input.threadId, input.linkId);
              const expected = input.action === "decline" ? "pending" : "invited";
              if (link.remote.role !== "host" || link.remote.state !== expected)
                return yield* changed;
              if (input.action === "decline") yield* transport.decline({ linkId: link.id });
              else yield* transport.revokeInvite({ linkId: link.id });
              dropCachedReplies(link.id);
              closedHere.add(link.id);
              yield* changeLink(input.commandId, link.id, () => ({ link: null }));
              yield* transport.saveState(link.id, undefined);
              return { linkId: link.id };
            }
            case "approve": {
              const link = yield* ownLink(input.threadId, input.linkId);
              if (link.remote.role !== "host" || link.remote.state !== "pending")
                return yield* changed;
              const thread = yield* readThread(input.threadId);
              const workspace =
                thread === undefined ? link.workspace : yield* resolveApprovalWorkspace(thread);
              yield* transport.approve({ linkId: link.id });
              yield* changeLink(input.commandId, link.id, (current) => ({
                link: {
                  ...withRemote(without(current, "matchCode", "inviteExpiresAt"), {
                    state: "active",
                    policy: {
                      ...current.remote.policy,
                      ...(current.remote.policy.folderWrite === true && input.folderWrite !== true
                        ? { folderWrite: false }
                        : {}),
                    },
                  }),
                  workspace,
                },
                notices: [
                  `Linked with “${linkPeerTitle(current.remote.peerName)}” (on another computer)`,
                ],
              }));
              yield* sendFacts(link.id);
              return { linkId: link.id };
            }
            case "set-policy": {
              const link = yield* ownLink(input.threadId, input.linkId);
              yield* changeLink(input.commandId, link.id, (current) => ({
                link: withRemote(current, {
                  policy: {
                    incoming: input.incoming ?? current.remote.policy.incoming,
                    folder: input.folder ?? current.remote.policy.folder,
                    ...((input.folder ?? current.remote.policy.folder) === "read" &&
                    (input.folderWrite ??
                      (input.folder === undefined && current.remote.policy.folderWrite === true))
                      ? { folderWrite: true }
                      : {}),
                    showModel: input.showModel ?? current.remote.policy.showModel,
                  },
                }),
              }));
              // Takes effect on the next facts, without a reconnect.
              yield* sendFacts(link.id);
              return { linkId: link.id };
            }
            case "list-held": {
              const link = yield* ownLink(input.threadId, input.linkId);
              return { linkId: link.id, held: (yield* loadState(link.id)).held };
            }
            case "deliver-held":
            case "discard-held": {
              const link = yield* ownLink(input.threadId, input.linkId);
              if (input.action === "deliver-held" && link.remote.state !== "active")
                return yield* changed;
              const state = yield* loadState(link.id);
              const entry = state.held.find((held) => held.heldId === input.heldId);
              if (entry === undefined)
                return yield* new ThreadLinkError({ message: "This message is no longer held." });
              // Delivered first: a failed dispatch leaves the message held, not lost.
              if (input.action === "deliver-held")
                yield* dispatchIncoming(link, entry.text, entry.heldId);
              const after = yield* loadState(link.id);
              const next = {
                ...after,
                held: after.held.filter((held) => held.heldId !== entry.heldId),
              };
              yield* transport.saveState(link.id, next);
              yield* setHeldCount(link.id, heldOf(next));
              return { linkId: link.id };
            }
          }
        }
      });

    const ownLink = (threadId: ThreadId, linkId: CommandId) =>
      Effect.gen(function* () {
        const link = linkById(yield* readThread(threadId), linkId);
        if (!isRemoteLink(link) || chatOfLink.get(linkId) !== threadId) return yield* changed;
        return link;
      });

    const send: RemoteLinkServiceShape["send"] = (input) =>
      serial(
        Effect.gen(function* () {
          if (!(yield* switchedOn)) return yield* unavailable;
          if (yield* enforceRequire) return yield* encryptionRequired;
          const link = yield* ownLink(input.threadId, input.linkId);
          if (link.remote.state !== "active")
            return yield* new ThreadLinkError({
              message:
                link.remote.state === "ended"
                  ? "This link has ended."
                  : link.remote.state === "pending" && link.remote.role === "dialer"
                    ? REMOTE_LINK_PENDING_APPROVAL_MESSAGE
                    : "The other side has not approved this link yet.",
            });
          if (remoteMessageProblem(input.text) !== undefined)
            return yield* new ThreadLinkError({
              message: "A linked chat on another computer takes text up to 16 KiB.",
            });
          // The peer drops an id it has seen, so other words under a used key get their own.
          const id = NodeCrypto.createHash("sha256")
            .update(`${link.id}\n${input.key}\n${input.text}`)
            .digest("hex")
            .slice(0, 32);
          const delivery = yield* transport.send({
            linkId: link.id,
            frame: {
              t: "msg",
              id,
              text: input.text,
              sentAt: DateTime.formatIso(yield* DateTime.now),
            },
          });
          const waiting = unsettled.get(link.id) ?? new Set<string>();
          waiting.add(id);
          // Bounded like the outbox: older ids than its 50 can no longer be answered.
          if (waiting.size > LINK_LIMITS.outboxMessages)
            waiting.delete(waiting.values().next().value!);
          unsettled.set(link.id, waiting);
          return { delivery, frameId: id, offline: link.remote.offlineSince !== undefined };
        }),
      );

    // Unlink, archive and delete remove a link through the event sink; tell the transport.
    const latest = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
    yield* sink.stream({ eventType: "thread.metadata-updated", afterSequence: latest }).pipe(
      Stream.runForEach(({ event }) =>
        Effect.gen(function* () {
          if (!("threadLinkChanged" in event) || event.threadLinkChanged !== true) return;
          if (event.type !== "thread.metadata-updated") return;
          for (const linkId of remember(event.payload)) {
            chatOfLink.delete(linkId);
            forgetLink(linkId);
            if (closedHere.delete(linkId)) continue;
            yield* transport.end({ linkId: CommandId.make(linkId), reason: "unlinked" });
            // Not saved: the next link removed is still told to the other computer.
            yield* transport.saveState(CommandId.make(linkId), undefined).pipe(Effect.ignore);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    // `working` follows the chat's runs: a run starting or stopping resends this side's facts.
    yield* sink.stream({ eventType: "run.updated", afterSequence: latest }).pipe(
      Stream.runForEach(({ event }) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated") return;
          for (const linkId of linksOfChat.get(event.payload.threadId) ?? []) {
            const working = event.payload.status === "running";
            if (factsPace.get(linkId)?.working === working) continue;
            yield* serial(sendFacts(CommandId.make(linkId)));
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    /** The runtime's callbacks change nothing while links are not on; ending stays allowed. */
    const whileOn = (effect: Effect.Effect<void>) =>
      Effect.flatMap(switchedOn, (on) => (on ? effect : Effect.void));
    yield* refreshFileAvailability;
    if (linkFiles !== undefined && Option.isSome(contextSwitch)) {
      yield* contextSwitch.value.changes.pipe(
        Stream.runForEach(() => refreshFileAvailability),
        Effect.forkScoped,
      );
    }
    return RemoteLinkService.of({
      command,
      send,
      received,
      requested: ({ linkId, matchCode }) =>
        whileOn(
          serial(
            // Used: the invite's cached reply goes now, not only when next asked for.
            Effect.sync(() => dropCachedReplies(linkId)).pipe(
              Effect.andThen(() =>
                changeLink(nextKey(linkId, "requested"), linkId, (link) =>
                  link.remote.state === "invited" ||
                  (link.remote.state === "pending" && link.remote.matchCode !== matchCode)
                    ? {
                        link: withRemote(without(link, "inviteExpiresAt"), {
                          state: "pending",
                          matchCode,
                        }),
                      }
                    : undefined,
                ).pipe(Effect.ignore),
              ),
            ),
          ),
        ),
      approved: (linkId) =>
        whileOn(
          serial(
            Effect.gen(function* () {
              // The folder this side reads from is fixed at approval (L7a).
              const threadId = chatOfLink.get(linkId);
              const thread = threadId === undefined ? undefined : yield* readThread(threadId);
              const workspace =
                thread === undefined ? undefined : yield* resolveApprovalWorkspace(thread);
              let approvedNow = false;
              yield* changeLink(nextKey(linkId, "approved"), linkId, (link) => {
                if (link.remote.state !== "pending") return undefined;
                approvedNow = true;
                return {
                  link: {
                    ...withRemote(without(link, "matchCode"), { state: "active" }),
                    ...(workspace === undefined ? {} : { workspace }),
                  },
                  notices: [REMOTE_LINK_APPROVED_NOTICE],
                };
              }).pipe(Effect.ignore);
              if (approvedNow) yield* sendFacts(linkId);
            }),
          ),
        ),
      connection: (linkId, online) =>
        whileOn(
          online
            ? serial(
                Effect.gen(function* () {
                  // Facts follow a reconnect only; the store writes that sending facts causes report
                  // the link online again and must not send facts again (a loop the peer closes on).
                  let reconnected = awaySince.delete(linkId);
                  yield* changeLink(nextKey(linkId, "connection"), linkId, (link) => {
                    if (link.remote.state !== "active" || link.remote.offlineSince === undefined)
                      return undefined;
                    reconnected = true;
                    return { link: without(link, "offlineSince") };
                  }).pipe(Effect.ignore);
                  if (reconnected) yield* sendFacts(linkId);
                }),
              )
            : Effect.gen(function* () {
                if (awaySince.has(linkId)) return;
                const since = yield* DateTime.now;
                awaySince.set(linkId, since);
                const showOffline = serial(
                  Effect.suspend(() =>
                    awaySince.get(linkId) !== since
                      ? Effect.void
                      : changeLink(nextKey(linkId, "connection"), linkId, (link) =>
                          link.remote.state !== "active" || link.remote.offlineSince !== undefined
                            ? undefined
                            : {
                                link: withRemote(link, { offlineSince: DateTime.formatIso(since) }),
                              },
                        ).pipe(Effect.ignore),
                  ),
                );
                if (offlineAfterMs === 0) return yield* showOffline;
                yield* Effect.sleep(offlineAfterMs).pipe(
                  Effect.andThen(showOffline),
                  Effect.forkIn(scope),
                );
              }),
        ),
      ended: (linkId, reason, notice) => serial(endLink(linkId, reason, notice)),
      outboxDropped: (linkId, count) =>
        whileOn(
          serial(
            changeLink(nextKey(linkId, "dropped"), linkId, (link) => ({
              link,
              notices: [
                `${count === 1 ? "A message" : `${count} messages`} to “${linkPeerTitle(link.remote.peerName)}” could not be delivered (7 days without contact)`,
              ],
            })).pipe(Effect.ignore),
          ),
        ),
      enforceRequire: serial(refreshFileAvailability.pipe(Effect.andThen(enforceRequire))),
      readFiles: (input) =>
        Effect.gen(function* () {
          const checked = yield* serial(
            Effect.gen(function* () {
              if (!(yield* switchedOn)) return yield* unavailable;
              if (yield* enforceRequire) return yield* encryptionRequired;
              const link = yield* ownLink(input.threadId, input.linkId);
              if (link.remote.state === "pending" && link.remote.role === "dialer")
                return yield* new ThreadLinkError({
                  message: REMOTE_LINK_PENDING_APPROVAL_MESSAGE,
                });
              const access = remoteLinkFolderAccess(link);
              if (access === undefined || (input.request.op === "write" && access !== "write")) {
                return {
                  peerName: link.remote.peerName,
                  denied: true as const,
                };
              }
              return {
                peerName: link.remote.peerName,
                linkId: link.id,
                denied: false as const,
              };
            }),
          );
          if (checked.denied) {
            return {
              peerName: checked.peerName,
              response: { ok: false as const, error: "policy" as const },
            };
          }
          const response: LinkFileResponsePayload =
            transport.sendFileRequest === undefined
              ? { ok: false, error: "offline" }
              : yield* transport.sendFileRequest({
                  linkId: checked.linkId,
                  request: input.request,
                });
          if (yield* requireBlocks) {
            yield* serial(enforceRequire);
            return yield* encryptionRequired;
          }
          return { peerName: checked.peerName, response };
        }),
      writeSharedFolder: (linkId, args) =>
        Effect.gen(function* () {
          const journal = options.journal;
          if (journal === undefined) return { ok: false as const, error: "policy" as const };
          const grant = yield* sharedFolder(linkId, true);
          if (grant === undefined) return { ok: false as const, error: "policy" as const };
          return yield* journal
            .write({
              ...grant,
              linkId,
              args,
              authorize: sharedFolder(linkId, true).pipe(
                Effect.map((current) => current?.folder === grant.folder),
              ),
            })
            .pipe(
              Effect.map(({ version }): LinkFileResponsePayload => ({
                ok: true,
                result: { version },
              })),
              Effect.catchTags({
                LinkFolderError: ({ code }) => Effect.succeed({ ok: false as const, error: code }),
              }),
            );
        }),
      edits: (input) => options.journal?.edits(input) ?? Effect.succeed({ available: false }),
      resolveSharedFolder: (linkId) =>
        sharedFolder(linkId, false).pipe(
          Effect.map((grant) => (grant === undefined ? undefined : { folder: grant.folder })),
        ),
    });

    function sharedFolder(linkId: CommandId, writing: boolean) {
      return Effect.gen(function* () {
        if (!(yield* switchedOn)) return undefined;
        if (yield* requireBlocks) {
          if (!writing) yield* serial(enforceRequire);
          return undefined;
        }
        const threadId = chatOfLink.get(linkId);
        if (threadId === undefined) return undefined;
        const thread = yield* readThread(threadId);
        if (thread === undefined || thread.archivedAt !== null || thread.deletedAt !== null) {
          return undefined;
        }
        const link = linkById(thread, linkId);
        if (
          !isRemoteLink(link) ||
          link.remote.state !== "active" ||
          link.remote.policy.folder !== "read" ||
          (writing && link.remote.policy.folderWrite !== true) ||
          link.workspace.ownerThreadId !== thread.id ||
          link.workspace.directory === null
        ) {
          return undefined;
        }
        return { folder: link.workspace.directory, threadId, peer: link.remote.peerName };
      });
    }
  });

/**
 * The remote peer service on a given transport (tests use the in-memory one). The real one is
 * `RemoteLinkRuntime.layerFromLinkRuntime` on L4. Not in the server runtime yet: until it is,
 * `threadLinks.remote` and `link:` sends answer that linking to another computer is not available.
 */
export const layer = (options: RemoteLinkServiceOptions = {}) =>
  Layer.effect(RemoteLinkService, makeRemoteLinkService(options));

export const unavailable = new ThreadLinkError({
  message: "Links to other computers are off in this computer’s settings.",
});
