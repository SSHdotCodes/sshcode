import {
  CommandId,
  LINK_LIMITS,
  type LinkFactsFrame,
  type LinkFileFrame,
  ThreadLinkError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeLinkFileSeam } from "../link/LinkFiles.ts";
import {
  LinkRuntime,
  type LinkFileSeam,
  type LinkMessageSeam,
  type LinkRequireGate,
  type LinkRuntimeService,
} from "../link/LinkRuntime.ts";
import type { LinkEndedReason } from "../link/LinkRemoteStore.ts";
import { LinkFolderReader, type LinkFolderReaderShape } from "../workspace/LinkFolderReader.ts";
import * as LinkEditJournal from "../link/LinkEditJournal.ts";
import * as EventSink from "./EventSink.ts";
import {
  makeRemoteLinkService,
  RemoteLinkService,
  type RemoteLinkAnswer,
  type RemoteLinkLocalState,
  type RemoteLinkServiceOptions,
  type RemoteLinkServiceShape,
  RemoteLinkTransport,
  type RemoteLinkTransportShape,
} from "./RemoteLinkService.ts";

/** The host manages invites and approval. Only the host can end the share for a link. */
export type RemoteLinkHostSeam = Pick<
  RemoteLinkTransportShape,
  "createInvite" | "revokeInvite" | "approve" | "decline"
> & {
  readonly checkIncomingInvite?: (url: string) => Effect.Effect<void, ThreadLinkError>;
  readonly end?: (input: {
    readonly linkId: CommandId;
    readonly reason: "unlinked" | "encryption";
  }) => Effect.Effect<void>;
};

const noHost = new ThreadLinkError({
  message: "This computer can accept a link invite but not create one.",
  reason: "no-guest-address",
});

const notAnInvite = new ThreadLinkError({
  message: "This is not a SSHCode link invite.",
  reason: "invite-invalid",
});

const encryptionRequired = new ThreadLinkError({
  message: "This computer requires end-to-end encryption, so links to other computers are off.",
  reason: "encryption-required",
});

/** Errors from pasting an invite, as a screen tells them apart. */
/** The plain line a failed paste shows. Exported for tests. */
export function pasteError(error: {
  readonly _tag: string;
  readonly reason?: string;
  readonly statusCode?: number;
}) {
  switch (error._tag) {
    case "InvalidLinkInviteError":
      return notAnInvite;
    case "LinkDialError":
      // The host answers 404 for a secret it has no live grant for (used, or never valid).
      return error.reason === "unauthorized" ||
        error.reason === "invalid-origin" ||
        (error.reason === "http-error" && error.statusCode === 404)
        ? new ThreadLinkError({
            message: "This invite is invalid or has expired.",
            reason: "invite-invalid",
          })
        : error.reason === "http-error" && error.statusCode === 429
          ? // The other computer limits tries per address; a pause clears it.
            new ThreadLinkError({
              message: "Too many tries. Wait a minute, then try the invite again.",
            })
          : new ThreadLinkError({ message: "Can't reach the other computer." });
    case "LinkRuntimeError":
      return error.reason === "encryption-required"
        ? encryptionRequired
        : new ThreadLinkError({ message: "Could not link to the other computer." });
    default:
      return new ThreadLinkError({ message: "Could not link to the other computer." });
  }
}

export function makeRuntimeTransport(input: {
  readonly runtime: LinkRuntimeService;
  readonly requireGate: LinkRequireGate;
  readonly host?: RemoteLinkHostSeam;
}): RemoteLinkTransportShape {
  const { runtime, host } = input;
  // L4 dedupes and rate-limits durably before a message reaches L5; these copies only serve
  // RemoteLinkService's own checks and need not survive a restart.
  const seen = new Map<string, RemoteLinkLocalState["seen"]>();
  const received = new Map<string, RemoteLinkLocalState["received"]>();
  return {
    createInvite: (request) => host?.createInvite(request) ?? Effect.fail(noHost),
    revokeInvite: (request) => host?.revokeInvite(request) ?? Effect.void,
    approve: (request) =>
      host === undefined
        ? Effect.fail(noHost)
        : host
            .approve(request)
            .pipe(
              Effect.andThen(
                runtime
                  .notifyHostApproved(request.linkId)
                  .pipe(
                    Effect.mapError(
                      () => new ThreadLinkError({ message: "Could not approve the link." }),
                    ),
                  ),
              ),
            ),
    decline: (request) => host?.decline(request) ?? Effect.void,
    pasteInvite: (inviteUrl) =>
      Effect.gen(function* () {
        if (host?.checkIncomingInvite) yield* host.checkIncomingInvite(inviteUrl);
        const accept = yield* runtime.redeemInvite(inviteUrl).pipe(Effect.mapError(pasteError));
        return ({ linkId, facts }) =>
          accept({ linkId, localFacts: facts }).pipe(
            Effect.mapError(pasteError),
            Effect.map((record) => ({
              origin: record.origin ?? "",
              ...(record.matchCode === undefined ? {} : { matchCode: record.matchCode }),
            })),
          );
      }),
    send: ({ linkId, frame }) =>
      frame.t === "facts"
        ? runtime.sendFacts(linkId, frame).pipe(
            Effect.as("sent" as const),
            Effect.mapError(() => new ThreadLinkError({ message: "This link has ended." })),
          )
        : runtime.sendMessage(linkId, frame.text, frame.id).pipe(
            Effect.map((sent) => sent.delivery),
            Effect.mapError((error) =>
              error._tag === "LinkRemoteStoreError"
                ? notSaved
                : error.reason === "outbox-full"
                  ? outboxFull
                  : new ThreadLinkError({
                      message:
                        error.reason === "encryption-required"
                          ? encryptionRequired.message
                          : "This link has ended.",
                    }),
            ),
          ),
    sendFileRequest: ({ linkId, request }) => runtime.sendFileRequest(linkId, request),
    end: ({ linkId, reason }) =>
      runtime.unlink(linkId, reason === "encryption" ? "encryption" : undefined).pipe(
        Effect.ignore,
        // The host also stops the share, so the credential and invite die with the link.
        Effect.andThen(host?.end?.({ linkId, reason }) ?? Effect.void),
      ),
    requireState: input.requireGate.requireState,
    loadState: (linkId) =>
      runtime.getInbox(linkId).pipe(
        Effect.mapError(() => storeError),
        Effect.map((inbox) =>
          inbox === undefined && !seen.has(linkId)
            ? undefined
            : {
                seen: seen.get(linkId) ?? [],
                received: received.get(linkId) ?? [],
                nextMessage: inbox?.nextMessage ?? 0,
                ...(inbox?.delivering === undefined ? {} : { delivering: inbox.delivering }),
                factsRev: inbox?.factsRev ?? 0,
                held: inbox?.held ?? [],
              },
        ),
      ),
    saveState: (linkId, state) =>
      Effect.gen(function* () {
        yield* runtime
          .setInbox(
            linkId,
            state === undefined
              ? undefined
              : {
                  held: state.held,
                  nextMessage: state.nextMessage,
                  ...(state.delivering === undefined ? {} : { delivering: state.delivering }),
                  factsRev: state.factsRev,
                },
          )
          .pipe(Effect.mapError(() => storeError));
        if (state === undefined) {
          seen.delete(linkId);
          received.delete(linkId);
        } else {
          seen.set(linkId, state.seen);
          received.set(linkId, state.received);
        }
      }),
  };
}

/** `link-remote.json` could not be read or written: nothing is acknowledged or changed. */
const storeError = new ThreadLinkError({
  message: "This computer could not save the link's state.",
});

/** A message the agent sent and this computer could not write down; the link itself is fine. */
const notSaved = new ThreadLinkError({
  message: "Not sent: this computer could not save it. Its disk may be full. Send it again later.",
});

const outboxFull = new ThreadLinkError({
  message: `Not sent: ${LINK_LIMITS.outboxMessages} messages already wait for the other computer. They go out by themselves; send this again later.`,
});

/** How each way an L4 link ends reads on this side's chat. */
function endedOf(reason: LinkEndedReason) {
  switch (reason) {
    case "local-unlinked":
      // This side unlinked: the link already left the chat.
      return undefined;
    case "remote-declined":
      return { reason: "declined" as const };
    case "local-encryption-required":
      return { reason: "encryption" as const };
    case "remote-encryption-required":
      return { reason: "peer-encryption" as const };
    case "idle-expired":
      return { reason: "silent" as const };
    case "version-mismatch":
      return {
        reason: "peer-unlinked" as const,
        notice: "The other SSHCode is too old for linking.",
      };
    case "remote-unlinked":
    case "remote-ended":
    case "missing-credential":
      return { reason: "peer-unlinked" as const };
  }
}

/**
 * L4's seam into `service`. A message waits for its answer (L4 sends it as `ack`/`refused`);
 * every other callback is queued for one worker, because L4 calls some of them while the
 * service itself is inside a call to the runtime.
 */
export function makeRemoteLinkMessageSeam(
  service: Deferred.Deferred<RemoteLinkServiceShape>,
  events: Queue.Queue<(service: RemoteLinkServiceShape) => Effect.Effect<void>>,
): LinkMessageSeam {
  const later = (event: (service: RemoteLinkServiceShape) => Effect.Effect<void>) =>
    Queue.offer(events, event).pipe(Effect.asVoid);
  return {
    // A message waits its turn behind every earlier `approved`, `facts` and end, so it never
    // overtakes them; the socket's loop awaits the answer, the worker never awaits the socket.
    onMessage: (linkId, frame) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<RemoteLinkAnswer | undefined>();
        yield* later((ready) =>
          ready.received(CommandId.make(linkId), frame).pipe(
            Effect.exit,
            Effect.flatMap((exit) => Deferred.done(answer, exit)),
            Effect.asVoid,
          ),
        );
        return (yield* Deferred.await(answer)) ?? { refused: "ended" as const };
      }),
    onMessageAck: (linkId, id, status) =>
      later((ready) =>
        Effect.asVoid(ready.received(CommandId.make(linkId), { t: "ack", id, status })),
      ),
    onMessageRefused: (linkId, id, reason) =>
      later((ready) =>
        Effect.asVoid(
          ready.received(CommandId.make(linkId), {
            t: "refused",
            ...(id === undefined ? {} : { id }),
            reason,
          }),
        ),
      ),
    onOutboxDropped: (linkId, count, reason) =>
      later((ready) => ready.outboxDropped(CommandId.make(linkId), count, reason)),
    onFacts: (linkId, facts: LinkFactsFrame) =>
      later((ready) => Effect.asVoid(ready.received(CommandId.make(linkId), facts))),
    onLinkStateChanged: (linkId, snapshot) =>
      later((ready) =>
        Effect.gen(function* () {
          const id = CommandId.make(linkId);
          if (snapshot.state === "pending" && snapshot.matchCode !== undefined)
            yield* ready.requested({ linkId: id, matchCode: snapshot.matchCode });
          if (snapshot.state === "active") {
            yield* ready.approved(id);
            yield* ready.connection(id, snapshot.offlineSince === undefined);
          }
        }),
      ),
    onLinkEnded: (linkId, reason) =>
      later((ready) => {
        const ended = endedOf(reason);
        return ended === undefined
          ? Effect.void
          : ready.ended(CommandId.make(linkId), ended.reason, ended.notice);
      }),
  };
}

/**
 * L4's file seam (`LinkFileSeam`) into `service` + `LinkFolderReader`. Before checking link
 * authorization, a barrier waits for any already-queued lifecycle events (`approved`, `ended`)
 * in `events` so file ops observe the ordered link state, while the filesystem read itself runs
 * outside `events` so up to 4 concurrent file ops (§10) never block lifecycle events.
 */
export function makeRemoteLinkFileSeam(
  service: Deferred.Deferred<RemoteLinkServiceShape>,
  events: Queue.Queue<(service: RemoteLinkServiceShape) => Effect.Effect<void>>,
  reader: LinkFolderReaderShape,
): LinkFileSeam {
  const seam = makeLinkFileSeam({
    reader,
    write: (linkId, args) =>
      Deferred.await(service).pipe(
        Effect.flatMap((ready) => ready.writeSharedFolder(linkId, args)),
      ),
    resolveFolder: (linkId) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.await(service);
        const barrier = yield* Deferred.make<void>();
        yield* Queue.offer(events, () => Deferred.succeed(barrier, undefined).pipe(Effect.asVoid));
        yield* Deferred.await(barrier);
        return yield* ready.resolveSharedFolder(linkId);
      }),
  });
  return {
    onFileRequest: (linkId: string, frame: LinkFileFrame) => seam.onFileRequest(linkId, frame),
  };
}

/**
 * `RemoteLinkService` on a real L4 runtime. `makeRuntime` builds L4's runtime with the seam this
 * layer hands it; the require gate's changes end every remote link (§11).
 */
export const layerFromLinkRuntime = <E, R>(input: {
  readonly makeRuntime: (
    seam: LinkMessageSeam,
    fileSeam?: LinkFileSeam,
  ) => Effect.Effect<LinkRuntimeService, E, R>;
  readonly requireGate: LinkRequireGate;
  readonly host?: RemoteLinkHostSeam;
  readonly options?: RemoteLinkServiceOptions;
}) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<RemoteLinkServiceShape>();
      const events =
        yield* Queue.unbounded<(service: RemoteLinkServiceShape) => Effect.Effect<void>>();
      const seam = makeRemoteLinkMessageSeam(ready, events);
      const reader = yield* Effect.serviceOption(LinkFolderReader);
      const fileSeam = Option.isSome(reader)
        ? makeRemoteLinkFileSeam(ready, events, reader.value)
        : undefined;
      const runtime = yield* input.makeRuntime(seam, fileSeam);
      const journal = Option.isSome(reader)
        ? yield* LinkEditJournal.make(runtime.stateDir, reader.value)
        : undefined;
      const transport = makeRuntimeTransport({
        runtime,
        requireGate: input.requireGate,
        ...(input.host === undefined ? {} : { host: input.host }),
      });
      const service = yield* makeRemoteLinkService({
        ...input.options,
        ...(journal === undefined ? {} : { journal }),
      }).pipe(Effect.provideService(RemoteLinkTransport, transport));
      yield* Deferred.succeed(ready, service);
      // Startup: a require already on ends every link (§11), and the chats catch up with what
      // `link-remote.json` recorded before a crash the queue did not survive.
      yield* Queue.offer(events, (ready) => Effect.asVoid(ready.enforceRequire));
      const sink = yield* EventSink.EventSinkV2;
      const onChats = yield* sink.remoteLinkThreads.pipe(Effect.option);
      // A crash after a chat's link was removed and before the runtime heard of it leaves the
      // runtime's link without a chat: it ends like an unlink from this side (M4). Only when the
      // chats could be read, so a failed read never ends a link.
      if (Option.isSome(onChats)) {
        const known = new Set<string>(onChats.value.map(({ linkId }) => linkId));
        for (const stored of yield* runtime.listLinks.pipe(Effect.orElseSucceed(() => [])))
          if (stored.state !== "ended" && !known.has(stored.linkId))
            yield* runtime.endOrphan(stored.linkId);
      }
      for (const { linkId } of Option.getOrElse(onChats, () => [])) {
        const stored = yield* runtime.getLink(linkId).pipe(Effect.orElseSucceed(() => undefined));
        if (stored === undefined) continue;
        if (stored.state === "ended" && stored.endedReason !== undefined)
          yield* seam.onLinkEnded?.(linkId, stored.endedReason) ?? Effect.void;
        else if (stored.state === "active" || stored.state === "pending")
          yield* seam.onLinkStateChanged?.(linkId, stored) ?? Effect.void;
      }
      yield* Queue.take(events).pipe(
        Effect.flatMap((event) => event(service).pipe(Effect.ignore)),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* input.requireGate.changes.pipe(
        Stream.runForEach(() => Effect.asVoid(service.enforceRequire)),
        Effect.ignore,
        Effect.forkScoped,
      );
      // The host and dialer share the same runtime.
      return Context.make(RemoteLinkService, service).pipe(Context.add(LinkRuntime, runtime));
    }),
  );
